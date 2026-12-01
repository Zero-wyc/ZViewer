package sfu

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

// EngineOptions 是媒体面的网络配置
type EngineOptions struct {
	// Port 是媒体 UDP 端口，0 表示由内核分配，实际端口从 Port() 读
	Port int
	// TCPPort 是媒体 TCP 端口，0 表示与 Port 同号。桌面壳里 3333/tcp 已用于
	// 网页，必须显式给 3337，否则绑定失败并退化成只有 UDP
	TCPPort int
	// ListenHost 是监听地址，空表示所有接口
	ListenHost string
	// PublicIP 是 NAT 1:1 的公网地址，作为额外候选下发而不替换本地候选：
	// 同机与同网段客户端仍依赖本地候选，hairpin 并非都支持
	PublicIP string
	// PublicPort 是媒体 UDP 在公网侧的真实端口，0 或与 Port 相同表示同号
	// 端口映射部署必须填对外端口，否则对端会打到一个无人监听的端口
	PublicPort int
	// PublicTCPPort 是媒体 TCP 在公网侧的真实端口，0 或与 TCPPort 相同表示同号
	PublicTCPPort int
	// DisableTCP 关闭 ICE/TCP 候选，只在确认客户端都能走 UDP 时用
	DisableTCP bool
	// IncludeLoopback 让本机回环也成为候选，本机开发必须开
	IncludeLoopback bool
}

// Engine 持有一对媒体端口（UDP + TCP）与据此装配的 SettingEngine
// 生命周期归装配层，Media 只持有快照，不负责关闭 listener
type Engine struct {
	settings  webrtc.SettingEngine
	udpConn   *net.UDPConn
	tcpLister *net.TCPListener
	tcpMux    ice.TCPMux
	udpMux    ice.UDPMux
	port      int
	tcpPort   int
	// tcpEnabled 在 TCP listener 起不来时为 false，tcpErr 记录原因
	// 降级是设计好的，但必须留下可见日志：只放行 TCP 的隧道上会直接不通
	tcpEnabled bool
	tcpErr     error

	// mu 保护对外地址与两个 mux 包装器，UpdatePublicEndpoint 会在运行时改写
	mu sync.RWMutex
	// publicIP 是额外下发的公网候选地址，空表示只用本地候选
	publicIP string
	// publicPort / publicTCPPort 是公网侧的对外端口，0 表示与本机同号
	publicPort    int
	publicTCPPort int
	// udpAdvertiser / tcpAdvertiser 常驻，后续探测到公网地址时就地补上，
	// 不需要重建 listener 或引擎
	udpAdvertiser *advertisedUDPMux
	tcpAdvertiser *advertisedTCPMux
}

// NewEngine 绑定媒体端口，UDP 是主路径先绑，TCP 失败只降级为仅 UDP
func NewEngine(options EngineOptions) (*Engine, error) {
	if options.Port < 0 || options.Port > 65535 {
		return nil, fmt.Errorf("sfu: media port %d is out of range", options.Port)
	}
	host := options.ListenHost
	if host == "" {
		host = "0.0.0.0"
	}
	udpAddr, err := net.ResolveUDPAddr("udp4", net.JoinHostPort(host, strconv.Itoa(options.Port)))
	if err != nil {
		return nil, fmt.Errorf("sfu: resolve media address: %w", err)
	}
	udpConn, err := net.ListenUDP("udp4", udpAddr)
	if err != nil {
		return nil, fmt.Errorf("sfu: bind %s/udp: %w", net.JoinHostPort(host, strconv.Itoa(options.Port)), err)
	}
	engine := &Engine{udpConn: udpConn, port: udpConn.LocalAddr().(*net.UDPAddr).Port}
	engine.udpMux = webrtc.NewICEUDPMux(nil, udpConn)

	engine.settings.SetICEUDPMux(engine.udpMux)
	networkTypes := []webrtc.NetworkType{webrtc.NetworkTypeUDP4}
	tcpPort := options.TCPPort
	if tcpPort == 0 {
		tcpPort = engine.port
	}
	if tcpPort < 0 || tcpPort > 65535 {
		_ = udpConn.Close()
		return nil, fmt.Errorf("sfu: media tcp port %d is out of range", tcpPort)
	}
	engine.tcpPort = tcpPort
	if !options.DisableTCP {
		tcpAddr, resolveErr := net.ResolveTCPAddr("tcp4", net.JoinHostPort(host, strconv.Itoa(tcpPort)))
		if resolveErr != nil {
			engine.tcpErr = resolveErr
		}
		if resolveErr == nil {
			listener, listenErr := net.ListenTCP("tcp4", tcpAddr)
			if listenErr != nil {
				engine.tcpErr = listenErr
			}
			if listenErr == nil {
				engine.tcpLister = listener
				engine.tcpMux = webrtc.NewICETCPMux(nil, listener, 8)
				engine.settings.SetICETCPMux(engine.tcpMux)
				networkTypes = append(networkTypes, webrtc.NetworkTypeTCP4)
				engine.tcpEnabled = true
			}
		}
	}
	engine.settings.SetNetworkTypes(networkTypes)
	engine.settings.SetIncludeLoopbackCandidate(options.IncludeLoopback)
	// 禁用 mDNS：pion 默认把宿主候选藏成 <uuid>.local，非浏览器客户端解析不了
	engine.settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)

	// 对外端口：0 表示与本机同号，不做端口映射
	publicPort := 0
	if options.PublicPort > 0 && options.PublicPort != engine.port {
		publicPort = options.PublicPort
	}
	publicTCPPort := 0
	if engine.tcpEnabled && options.PublicTCPPort > 0 && options.PublicTCPPort != engine.tcpPort {
		publicTCPPort = options.PublicTCPPort
	}

	// 改写规则不进 engine.settings：IP 会运行时变化，而 SettingEngine 的
	// 值拷贝会被 Media 长期持有，规则改由 Settings() 按当前地址生成
	if options.PublicIP != "" {
		if _, ruleErr := mediaAddressRewriteRules(options.PublicIP); ruleErr != nil {
			_ = engine.Close()
			return nil, ruleErr
		}
	}

	// 两个 mux 包装器常驻：advertised 为空时完全透传，探测到公网地址后由
	// UpdatePublicEndpoint 就地填入
	engine.udpAdvertiser = newAdvertisedUDPMux(engine.udpMux, engine.udpConn.LocalAddr())
	engine.udpMux = engine.udpAdvertiser
	engine.settings.SetICEUDPMux(engine.udpMux)
	if engine.tcpEnabled {
		engine.tcpAdvertiser = newAdvertisedTCPMux(engine.tcpMux)
		engine.tcpMux = engine.tcpAdvertiser
		engine.settings.SetICETCPMux(engine.tcpMux)
	}
	if options.PublicIP != "" {
		engine.publicIP = options.PublicIP
		engine.publicPort = publicPort
		engine.publicTCPPort = publicTCPPort
		engine.applyAdvertisedLocked()
	}
	return engine, nil
}

// applyAdvertisedLocked 把当前对外地址同步到两个 mux 包装器，调用方需持锁
// 或处于构造期（尚无并发读者）
func (engine *Engine) applyAdvertisedLocked() {
	if engine.udpAdvertiser != nil {
		if engine.publicIP == "" {
			engine.udpAdvertiser.setAdvertised(nil)
		} else {
			port := engine.publicPort
			if port == 0 {
				port = engine.port
			}
			engine.udpAdvertiser.setAdvertised(&net.UDPAddr{
				IP: net.ParseIP(engine.publicIP), Port: port,
			})
		}
	}
	if engine.tcpAdvertiser != nil {
		if engine.publicIP == "" {
			engine.tcpAdvertiser.setAdvertised(nil, 0)
		} else {
			port := engine.publicTCPPort
			if port == 0 {
				port = engine.tcpPort
			}
			engine.tcpAdvertiser.setAdvertised(net.ParseIP(engine.publicIP), port)
		}
	}
}

// UpdatePublicEndpoint 在运行时更新对外地址（重新拨号、DDNS 变更），
// 只影响之后收集的候选，已建立的连接不受影响
func (engine *Engine) UpdatePublicEndpoint(publicIP string, publicPort, publicTCPPort int) error {
	address, err := netip.ParseAddr(strings.TrimSpace(publicIP))
	if err != nil || !address.Is4() {
		return fmt.Errorf("sfu: public IP %q must be an IPv4 address", publicIP)
	}
	engine.mu.Lock()
	defer engine.mu.Unlock()
	engine.publicIP = address.String()
	engine.publicPort = 0
	if publicPort > 0 && publicPort != engine.port {
		engine.publicPort = publicPort
	}
	engine.publicTCPPort = 0
	if engine.tcpEnabled && publicTCPPort > 0 && publicTCPPort != engine.tcpPort {
		engine.publicTCPPort = publicTCPPort
	}
	engine.applyAdvertisedLocked()
	return nil
}

// mediaAddressRewriteRules 把对外地址编译成候选改写规则
//
// 用 Append 而非 Replace：本地候选保留，公网候选追加一条，同机与 hairpin
// 场景仍靠本地候选；保留 TCP4 是必须的，TCP 候选的 IP 只能来自改写
func mediaAddressRewriteRules(publicIP string) ([]webrtc.ICEAddressRewriteRule, error) {
	// 只认 IP 字面量：地址改写不接受域名，配成域名要到建 PeerConnection
	// 时才报错，那时共享已经开播，界面上只剩黑屏
	address, err := netip.ParseAddr(strings.TrimSpace(publicIP))
	if err != nil || !address.Is4() {
		return nil, fmt.Errorf("sfu: public IP %q must be an IPv4 address", publicIP)
	}
	return []webrtc.ICEAddressRewriteRule{{
		External:        []string{address.String()},
		AsCandidateType: webrtc.ICECandidateTypeHost,
		Mode:            webrtc.ICEAddressRewriteAppend,
		Networks:        []webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeTCP4},
	}}, nil
}

// advertisedUDPMux 在 mux 的监听地址里补一条「对外 IP:对外端口」
//
// 端口映射只能落在这一层：候选端口取自 mux，地址改写没有端口位；补出来的
// 条目只影响对端往哪打，收发仍走本机绑定的 socket
type advertisedUDPMux struct {
	inner      ice.UDPMux
	listenAddr net.Addr

	mu         sync.RWMutex
	advertised *net.UDPAddr
}

func newAdvertisedUDPMux(inner ice.UDPMux, listenAddr net.Addr) *advertisedUDPMux {
	return &advertisedUDPMux{inner: inner, listenAddr: listenAddr}
}

func (m *advertisedUDPMux) setAdvertised(addr *net.UDPAddr) {
	m.mu.Lock()
	m.advertised = addr
	m.mu.Unlock()
}

func (m *advertisedUDPMux) current() *net.UDPAddr {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.advertised
}

func (m *advertisedUDPMux) Close() error { return m.inner.Close() }

func (m *advertisedUDPMux) RemoveConnByUfrag(ufrag string) { m.inner.RemoveConnByUfrag(ufrag) }

// GetListenAddresses 在真实监听地址之后追加对外地址，本地与同网段客户端
// 继续走局域网候选
func (m *advertisedUDPMux) GetListenAddresses() []net.Addr {
	addresses := m.inner.GetListenAddresses()
	advertised := m.current()
	if advertised == nil {
		return addresses
	}
	out := make([]net.Addr, 0, len(addresses)+1)
	out = append(out, addresses...)
	return append(out, advertised)
}

func (m *advertisedUDPMux) GetConn(ufrag string, addr net.Addr) (net.PacketConn, error) {
	// 对外地址只决定候选怎么写，交给底层之前换回真实监听地址，
	// 免得底层 mux 的地址校验把它当成非法地址拒掉
	if advertised := m.current(); advertised != nil && addr != nil && addr.String() == advertised.String() {
		addr = m.listenAddr
	}
	return m.inner.GetConn(ufrag, addr)
}

// advertisedTCPMux 为 TCP 候选额外提供对外端口版本：pion 收集 TCP 候选时
// 只有本机 IP，无法区分改写后的公网条目，这里返回两个 conn 让两种 IP 各取所需
// 代价是每个网卡多一条连不上的候选，ICE 会很快跳过
type advertisedTCPMux struct {
	inner ice.TCPMux

	mu         sync.RWMutex
	publicIP   net.IP
	publicPort int
}

func newAdvertisedTCPMux(inner ice.TCPMux) *advertisedTCPMux {
	return &advertisedTCPMux{inner: inner}
}

func (m *advertisedTCPMux) setAdvertised(ip net.IP, port int) {
	m.mu.Lock()
	m.publicIP = ip
	m.publicPort = port
	m.mu.Unlock()
}

func (m *advertisedTCPMux) current() (net.IP, int) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.publicIP, m.publicPort
}

func (m *advertisedTCPMux) Close() error { return m.inner.Close() }

func (m *advertisedTCPMux) RemoveConnByUfrag(ufrag string) { m.inner.RemoveConnByUfrag(ufrag) }

// LocalAddr 只用于判断 mux 绑在哪个 IP，ICE 用它过滤不可达的被动候选，
// 端口由 conn 决定
func (m *advertisedTCPMux) LocalAddr() net.Addr {
	return &net.TCPAddr{}
}

func (m *advertisedTCPMux) GetConnByUfrag(ufrag string, isIPv6 bool, local net.IP) (net.PacketConn, error) {
	return m.inner.GetConnByUfrag(ufrag, isIPv6, local)
}

// GetAllConns 同时给出「本机端口」和「对外端口」两个连接包装，
// 没有公网地址时只给本机那条
func (m *advertisedTCPMux) GetAllConns(ufrag string, isIPv6 bool, local net.IP) ([]net.PacketConn, error) {
	plain, err := m.inner.GetConnByUfrag(ufrag, isIPv6, local)
	if err != nil {
		return nil, err
	}
	publicIP, publicPort := m.current()
	if publicIP == nil || publicPort == 0 {
		return []net.PacketConn{plain}, nil
	}
	mapped, err := m.inner.GetConnByUfrag(ufrag, isIPv6, local)
	if err != nil {
		_ = plain.Close()
		return nil, err
	}
	return []net.PacketConn{
		plain,
		&advertisedConn{PacketConn: mapped, addr: &net.TCPAddr{IP: publicIP, Port: publicPort}},
	}, nil
}

// advertisedConn 只覆盖 LocalAddr，其余 I/O 全部走底层连接
type advertisedConn struct {
	net.PacketConn
	addr net.Addr
}

func (c *advertisedConn) LocalAddr() net.Addr { return c.addr }

// Settings 返回 ICE 配置快照，交给 sfu.Media / piikbridge 使用，
// 改写规则按当前公网 IP 生成，IP 变化后新连接自然拿到新地址
func (engine *Engine) Settings() webrtc.SettingEngine {
	engine.mu.RLock()
	publicIP := engine.publicIP
	engine.mu.RUnlock()
	snapshot := engine.settings
	if publicIP == "" {
		return snapshot
	}
	if rules, err := mediaAddressRewriteRules(publicIP); err == nil {
		// 规则已在 NewEngine / UpdatePublicEndpoint 校验过，这里失败只会是
		// pion 拒绝 NAT1To1 与改写规则混用，Engine 内部不会设置 NAT1To1
		_ = snapshot.SetICEAddressRewriteRules(rules...)
	}
	return snapshot
}

// Port 是实际绑定的媒体 UDP 端口
func (engine *Engine) Port() int { return engine.port }

// TCPPort 是实际绑定的媒体 TCP 端口，未启用 TCP 时也返回计划值
func (engine *Engine) TCPPort() int { return engine.tcpPort }

// TCPEnabled 报告 ICE/TCP 是否可用
func (engine *Engine) TCPEnabled() bool { return engine.tcpEnabled }

// Close 释放媒体端口
func (engine *Engine) Close() error {
	var errs []error
	if engine.udpMux != nil {
		errs = append(errs, engine.udpMux.Close())
	}
	if engine.tcpMux != nil {
		errs = append(errs, engine.tcpMux.Close())
	}
	if engine.udpConn != nil {
		errs = append(errs, engine.udpConn.Close())
	}
	if engine.tcpLister != nil {
		errs = append(errs, engine.tcpLister.Close())
	}
	return errors.Join(errs...)
}

// PublicIP 是额外下发到候选里的公网地址，未配置且尚未探测到时为空
func (engine *Engine) PublicIP() string {
	engine.mu.RLock()
	defer engine.mu.RUnlock()
	return engine.publicIP
}

// Describe 返回一行人类可读的端口状态，启动日志用
func (engine *Engine) Describe() string {
	describe := func() string {
		if !engine.tcpEnabled {
			if engine.tcpErr != nil {
				return fmt.Sprintf("%d/udp（媒体 TCP %d 未启用：%v）", engine.port, engine.tcpPort, engine.tcpErr)
			}
			return fmt.Sprintf("%d/udp（媒体 TCP 已关闭）", engine.port)
		}
		if engine.tcpPort == engine.port {
			return fmt.Sprintf("%d/udp + %d/tcp", engine.port, engine.port)
		}
		return fmt.Sprintf("%d/udp + %d/tcp", engine.port, engine.tcpPort)
	}
	text := describe()
	engine.mu.RLock()
	publicIP, publicPort, publicTCPPort := engine.publicIP, engine.publicPort, engine.publicTCPPort
	engine.mu.RUnlock()
	if publicIP != "" {
		text += "，对外 " + publicIP
		// 端口映射时同时写出对外端口与本机端口，便于对照部署配置
		if publicPort != 0 {
			text += fmt.Sprintf(":%d/udp（本机 %d）", publicPort, engine.port)
		} else {
			text += fmt.Sprintf(":%d/udp", engine.port)
		}
		if publicTCPPort != 0 {
			text += fmt.Sprintf("、:%d/tcp（本机 %d）", publicTCPPort, engine.tcpPort)
		} else if engine.tcpEnabled {
			text += fmt.Sprintf("、:%d/tcp", engine.tcpPort)
		}
	}
	return text
}
