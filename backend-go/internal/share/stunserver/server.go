// Package stunserver 是 ZViewer 自带的 STUN 反射端。
//
// Piik 的直连候选要靠 STUN 拿到双方观察到的反射地址，而 Google 的 STUN 在国内
// 基本不可用，公共 STUN 也时常抖动。自带一个 3478/udp 的反射端后，部署方只要
// 放通这一个端口，打洞就不再受第三方可用性影响。
//
// 只实现 RFC 5389 的 Binding 请求：不做 TURN（媒体中继交给 Piik 的 SFU），
// 也不做鉴权，STUN 无状态，反射地址本身不是秘密
package stunserver

import (
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"

	"github.com/pion/stun/v4"
)

// Options 是 STUN 监听参数。零值表示不启用
type Options struct {
	// Host 是监听地址，空 = 0.0.0.0
	Host string
	// Port 是 UDP 端口；0 表示不启用，负数非法
	Port int
	// PublicHost 是写进 ICE 配置的对外地址。
	//
	// 留空时：Host 不是通配地址就直接用它，是通配地址则取本机第一个非回环 IPv4。
	// 纯局域网部署够用，公网 / NAT 1:1 必须显式配置，否则客户端拿到的候选指向
	// 内网地址，连不上
	PublicHost string
	// PublicPort 是 STUN 在公网侧被映射到的端口；0 = 与本机 Port 同号。
	//
	// 路由器 / FRP 把 3334 转到 53334 时必须填：客户端会按 URL 里的端口去
	// 打 STUN，写成 3334 就是打一个公网上没人听的端口，反射候选全部拿不到
	PublicPort int
}

// Server 持有一个 STUN UDP listener。Close 之前一直服务
type Server struct {
	conn *net.UDPConn
	// host / publicPort 是构造时的入参，SetPublicHost 更新地址时要用它们
	// 重新拼 URL
	host       string
	publicPort int

	mu     sync.RWMutex
	urls   []string
	reason string
}

// Start 绑定端口并开始应答。Port 为 0 时返回 (nil, nil)
func Start(options Options) (*Server, error) {
	if options.Port == 0 {
		return nil, nil
	}
	if options.Port < 0 || options.Port > 65535 {
		return nil, fmt.Errorf("stun: port %d is out of range", options.Port)
	}
	host := options.Host
	if host == "" {
		host = "0.0.0.0"
	}
	address, err := net.ResolveUDPAddr("udp4", net.JoinHostPort(host, strconv.Itoa(options.Port)))
	if err != nil {
		return nil, fmt.Errorf("stun: resolve %s: %w", host, err)
	}
	conn, err := net.ListenUDP("udp4", address)
	if err != nil {
		return nil, fmt.Errorf("stun: bind %s: %w", address, err)
	}
	port := conn.LocalAddr().(*net.UDPAddr).Port
	server := &Server{conn: conn, host: host, publicPort: options.PublicPort}
	server.setPublicHost(options.PublicHost, port)
	go server.serve()
	return server, nil
}

// setPublicHost 决定写进 ICE 配置的 STUN URL。
//
// 自动探测到内网地址时不下发：容器 / NAT 部署里那是 172.x，浏览器照它发 Binding
// 只会每个候选白等一轮超时，日志还会显示「自建 STUN 已启用」。留空并记下原因，
// 由调用方明确告知
func (s *Server) setPublicHost(publicHost string, listenPort int) {
	public := strings.TrimSpace(publicHost)
	reason := ""
	if public == "" {
		public, reason = resolvePublicHost(s.host)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if public == "" {
		s.urls = nil
		s.reason = reason
		return
	}
	// URL 里的端口必须是对外端口：客户端照着它发包，写成本机端口时，
	// 端口转换的部署上这条 STUN 完全不可用（打洞只剩公共 STUN）
	publicPort := listenPort
	if s.publicPort > 0 {
		publicPort = s.publicPort
	}
	s.urls = []string{fmt.Sprintf("stun:%s", net.JoinHostPort(public, strconv.Itoa(publicPort)))}
	s.reason = ""
}

// SetPublicHost 在公网地址变化时更新 URL（家宽重新拨号、DDNS 变更）。
// 空字符串表示退回自动判定
func (s *Server) SetPublicHost(publicHost string) {
	if s == nil {
		return
	}
	s.setPublicHost(publicHost, s.Port())
}

// Reason 记录未下发 URL 的原因，正常时为空
func (s *Server) Reason() string {
	if s == nil {
		return ""
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.reason
}

// URLs 是下发给客户端的 ICE 地址，形如 `stun:example.com:3478`
func (s *Server) URLs() []string {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]string(nil), s.urls...)
}

// LocalAddr 返回实际绑定的地址（自检与日志用）
func (s *Server) LocalAddr() *net.UDPAddr {
	if s == nil {
		return nil
	}
	addr, _ := s.conn.LocalAddr().(*net.UDPAddr)
	return addr
}

// Port 返回实际监听的端口（配置 0 表示未启用时调用方不会拿到 Server）
func (s *Server) Port() int {
	if s == nil {
		return 0
	}
	return s.conn.LocalAddr().(*net.UDPAddr).Port
}

// Close 停止服务；可重复调用
func (s *Server) Close() error {
	if s == nil {
		return nil
	}
	return s.conn.Close()
}

func (s *Server) serve() {
	buffer := make([]byte, 1500)
	for {
		n, from, err := s.conn.ReadFromUDP(buffer)
		if err != nil {
			// 关闭 listener 也会读到错误，不当作失败
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		// pion 的 Message 只在 Raw 不变期间有效，buffer 会被下一次 ReadFrom 覆盖，
		// 必须拷一份再解码
		raw := make([]byte, n)
		copy(raw, buffer[:n])
		request := &stun.Message{Raw: raw}
		if err := request.Decode(); err != nil {
			continue
		}
		if request.Type != stun.BindingRequest {
			continue
		}
		response, err := stun.Build(
			stun.BindingSuccess,
			stun.NewTransactionIDSetter(request.TransactionID),
			&stun.XORMappedAddress{IP: from.IP, Port: from.Port},
		)
		if err != nil {
			continue
		}
		_, _ = s.conn.WriteToUDP(response.Raw, from)
	}
}

// resolvePublicHost 在没显式配置对外地址时挑一个能用的 IPv4。
//
// 只返回显式绑定地址或公网地址。自动枚举到内网地址（容器里的 172.x、家庭网络的
// 192.168.x）时返回空并给出原因：写进 ICE 配置后远端每个候选都要白试一次，日志
// 还会误报「自建 STUN 已启用」
func resolvePublicHost(host string) (string, string) {
	if ip := net.ParseIP(host); ip != nil && !ip.IsUnspecified() {
		// 显式绑定到某个地址（SHARE_STUN_HOST）是运维意图，直接采用
		return host, ""
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", fmt.Sprintf("枚举网卡失败: %v", err)
	}
	var private string
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, address := range addresses {
			network, ok := address.(*net.IPNet)
			if !ok {
				continue
			}
			ip := network.IP.To4()
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if !ip.IsPrivate() {
				return ip.String(), ""
			}
			if private == "" {
				private = ip.String()
			}
		}
	}
	if private != "" {
		return "", fmt.Sprintf("本机只有内网地址 %s，公网客户端无法用它到达 STUN；请配置 SHARE_MEDIA_PUBLIC_IP", private)
	}
	return "", "没有可用的 IPv4 地址"
}
