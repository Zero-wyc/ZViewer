// 公网地址探测：媒体面的候选地址必须是对端能到达的地址。
//
// 容器（docker bridge）、NAT 1:1、FRP 端口转发这些部署里，进程枚举接口只能
// 看到 172.x / 10.x：信令走 HTTP 反代照常通，媒体面却把内网地址写进 SDP，
// 远端客户端（手机 5G、外地电脑）把候选试完也连不上——表现就是「手机进房间
// 一直黑屏，服务端日志里什么都没有」。
//
// 这里用一次 STUN Binding 请求问外部服务器「你看到的我是谁」：返回的
// XOR-MAPPED-ADDRESS 就是 NAT 之后的地址，正是候选该写的地址。
//
// **要从媒体端口本身发**（ProbeEndpoint 的 localPort）：只有源端口就是媒体
// 端口时，映射回来的端口才有意义——同号说明宿主端口映射正确，不同号说明
// 候选里下发的端口在公网上根本没人听，远端一定连不上。用临时端口探测只能
// 拿到 IP，看不出这类错配（DiscoverPublicIP 就是这种轻量用法）。
package stunserver

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/pion/stun/v4"
)

// DefaultDiscoverTimeout 是整轮探测的时间上限。
//
// 启动路径上同步等待，不能久：几个 STUN 服务器并发问，正常国内 50ms 内就有
// 答复；1.5s 还没答说明出网 UDP 被封，继续等也不会变好。
const DefaultDiscoverTimeout = 1500 * time.Millisecond

// Endpoint 是外部服务器观测到的本机地址。
type Endpoint struct {
	Addr netip.Addr
	// Port 是公网侧的源端口。用临时端口探测时它没有意义。
	Port int
}

// DiscoverPublicIP 只探公网 IPv4，用临时 socket。
//
// 想同时知道端口映射是否正确，改用 ProbeEndpoint 并指定媒体端口。
func DiscoverPublicIP(ctx context.Context, urls []string, timeout time.Duration) (netip.Addr, error) {
	endpoint, err := ProbeEndpoint(ctx, urls, 0, timeout)
	if err != nil {
		return netip.Addr{}, err
	}
	return endpoint.Addr, nil
}

// ProbeEndpoint 从本机指定 UDP 端口向若干 STUN 服务器发 Binding 请求。
//
// urls 形如 `stun:stun.example.com:3478`；非 stun: 的条目（turn: 等）会被跳过。
// localPort 为 0 时用临时端口，为媒体端口时调用方可以拿返回值里的 Port 判断
// 宿主端口有没有和容器端口映射成同号。任一服务器先答复即返回；全部不可达时
// 在 timeout 后返回错误（含绑定失败——端口被占时调用方需要知道）。
func ProbeEndpoint(ctx context.Context, urls []string, localPort int, timeout time.Duration) (Endpoint, error) {
	if timeout <= 0 {
		timeout = DefaultDiscoverTimeout
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if localPort < 0 || localPort > 65535 {
		return Endpoint{}, fmt.Errorf("stun: local port %d is out of range", localPort)
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// 同一个 socket 问所有服务器：源端口只有一个，映射结果才可比。
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: localPort})
	if err != nil {
		bind := strconv.Itoa(localPort)
		if localPort == 0 {
			bind = "临时端口"
		}
		return Endpoint{}, fmt.Errorf("stun: bind %s/udp: %w", bind, err)
	}
	defer func() { _ = conn.Close() }()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	pending := make(map[[stun.TransactionIDSize]byte]struct{}, len(urls))
	for _, raw := range urls {
		uri, err := stun.ParseURI(strings.TrimSpace(raw))
		if err != nil || uri.Scheme != stun.SchemeTypeSTUN {
			// turns: / turn: 走 TCP，探到的地址和媒体面（udp4）不是一回事。
			continue
		}
		server, err := net.ResolveUDPAddr("udp4",
			net.JoinHostPort(uri.Host, strconv.Itoa(uri.Port)))
		if err != nil {
			continue
		}
		transactionID := stun.NewTransactionID()
		request, err := stun.Build(stun.BindingRequest, stun.NewTransactionIDSetter(transactionID))
		if err != nil {
			continue
		}
		if _, err := conn.WriteToUDP(request.Raw, server); err != nil {
			continue
		}
		pending[transactionID] = struct{}{}
	}
	if len(pending) == 0 {
		return Endpoint{}, errors.New("stun: no usable server to probe")
	}

	buffer := make([]byte, 1500)
	for {
		n, _, err := conn.ReadFromUDP(buffer)
		if err != nil {
			if ctx.Err() != nil {
				return Endpoint{}, fmt.Errorf(
					"stun: 探测公网地址超时（%d 个服务器均无应答）", len(pending))
			}
			return Endpoint{}, err
		}
		if n <= 0 {
			continue
		}
		raw := make([]byte, n)
		copy(raw, buffer[:n])
		response := &stun.Message{Raw: raw}
		if err := response.Decode(); err != nil {
			continue
		}
		if _, ok := pending[response.TransactionID]; !ok {
			// 不是我们这轮请求的回包（迟到的上一轮、或者别人的包），丢掉。
			continue
		}
		endpoint, err := mappedEndpoint(response)
		if err != nil {
			continue
		}
		return endpoint, nil
	}
}

// mappedEndpoint 取出 Binding 成功响应里的反射地址。
func mappedEndpoint(response *stun.Message) (Endpoint, error) {
	if response.Type != stun.BindingSuccess {
		return Endpoint{}, fmt.Errorf("stun: unexpected response %s", response.Type)
	}
	var mapped stun.XORMappedAddress
	if err := mapped.GetFrom(response); err != nil {
		return Endpoint{}, err
	}
	addr, ok := netip.AddrFromSlice(mapped.IP)
	if !ok || !addr.Is4() {
		return Endpoint{}, errors.New("stun: mapped address is not IPv4")
	}
	return Endpoint{Addr: addr.Unmap(), Port: mapped.Port}, nil
}

// UsablePublicAddr 报告 addr 是否值得写进媒体候选。
//
// 探测也可能拿到内网地址（同一局域网里就有 STUN、或者出网被中间设备改写成
// 私有地址），那种地址下发出去和没探测一样，还会让「已配置公网地址」的日志
// 撒谎，所以这里一并挡掉。
func UsablePublicAddr(addr netip.Addr) bool {
	if !addr.IsValid() || !addr.Is4() || addr.IsUnspecified() {
		return false
	}
	return !addr.IsLoopback() && !addr.IsPrivate() && !addr.IsLinkLocalUnicast()
}
