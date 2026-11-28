// 公网地址探测：媒体面的候选地址必须是对端能到达的地址。
//
// 容器（docker bridge）、NAT 1:1、FRP 端口转发这些部署里，进程枚举接口只能
// 看到 172.x / 10.x：信令走 HTTP 反代照常通，媒体面却把内网地址写进 SDP，
// 远端客户端（手机 5G、外地电脑）把候选试完也连不上——表现就是「手机进房间
// 一直黑屏，服务端日志里什么都没有」。
//
// 这里用一次 STUN Binding 请求问外部服务器「你看到的我是谁」：返回的
// XOR-MAPPED-ADDRESS 就是 NAT 之后的公网 IP，正是候选该写的地址。
// 只取 IP 不取端口——候选复用本地 mux 端口，端口映射由部署方保证 1:1
// （docker-compose 里 3333:3333/udp 就是这么写的）。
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
// 启动路径上同步等待，不能久：三个 STUN 服务器并发问，正常国内 50ms 内就有
// 答复；1.5s 还没答说明出网 UDP 被封，继续等也不会变好。
const DefaultDiscoverTimeout = 1500 * time.Millisecond

// DiscoverPublicIP 向给定的 STUN 服务器并发探测本机的公网 IPv4。
//
// urls 形如 `stun:stun.example.com:3478`；非 stun: 的条目（turn: 等）会被跳过。
// 任一服务器先答复即返回；全部不可达时在 timeout 后返回超时错误。
func DiscoverPublicIP(ctx context.Context, urls []string, timeout time.Duration) (netip.Addr, error) {
	if timeout <= 0 {
		timeout = DefaultDiscoverTimeout
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	type answer struct{ addr netip.Addr }
	probes := make(chan answer, len(urls))
	var queried int
	for _, raw := range urls {
		uri, err := stun.ParseURI(strings.TrimSpace(raw))
		if err != nil || uri.Scheme != stun.SchemeTypeSTUN {
			// turns: / turn: 走 TCP，探到的地址和媒体面（udp4）不是一回事。
			continue
		}
		queried++
		go func(uri *stun.URI) {
			addr, err := probeMappedAddress(ctx, uri)
			if err != nil {
				return
			}
			select {
			case probes <- answer{addr: addr}:
			case <-ctx.Done():
			}
		}(uri)
	}
	if queried == 0 {
		return netip.Addr{}, errors.New("stun: no usable server to probe")
	}

	select {
	case got := <-probes:
		return got.addr, nil
	case <-ctx.Done():
		return netip.Addr{}, fmt.Errorf("stun: 探测公网地址超时（%d 个服务器均无应答）", queried)
	}
}

// probeMappedAddress 用一个临时 socket 问一台服务器。
//
// 临时 socket 的本地端口是随机的，所以探测到的端口没有意义，调用方只用 IP。
func probeMappedAddress(ctx context.Context, uri *stun.URI) (netip.Addr, error) {
	dialer := &net.Dialer{}
	conn, err := dialer.DialContext(ctx, "udp4",
		net.JoinHostPort(uri.Host, strconv.Itoa(uri.Port)))
	if err != nil {
		return netip.Addr{}, err
	}
	defer func() { _ = conn.Close() }()

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	transactionID := stun.NewTransactionID()
	request, err := stun.Build(stun.BindingRequest, stun.NewTransactionIDSetter(transactionID))
	if err != nil {
		return netip.Addr{}, err
	}
	if _, err := conn.Write(request.Raw); err != nil {
		return netip.Addr{}, err
	}

	buffer := make([]byte, 1500)
	n, err := conn.Read(buffer)
	if err != nil {
		return netip.Addr{}, err
	}
	raw := make([]byte, n)
	copy(raw, buffer[:n])
	response := &stun.Message{Raw: raw}
	if err := response.Decode(); err != nil {
		return netip.Addr{}, err
	}
	if response.Type != stun.BindingSuccess {
		return netip.Addr{}, fmt.Errorf("stun: unexpected response %s", response.Type)
	}
	if response.TransactionID != transactionID {
		return netip.Addr{}, errors.New("stun: transaction id mismatch")
	}
	var mapped stun.XORMappedAddress
	if err := mapped.GetFrom(response); err != nil {
		return netip.Addr{}, err
	}
	addr, ok := netip.AddrFromSlice(mapped.IP)
	if !ok || !addr.Is4() {
		return netip.Addr{}, errors.New("stun: mapped address is not IPv4")
	}
	return addr.Unmap(), nil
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
