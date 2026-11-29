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

// EngineOptions 是媒体面的网络配置。
type EngineOptions struct {
	// Port 是媒体 UDP 端口。0 表示由内核分配（测试用），实际端口从 Port() 读。
	Port int
	// TCPPort 是媒体 TCP 端口；0 表示与 Port 同号。
	//
	// 默认同号是给「一台机器只跑这一个服务」的部署用的：只转 TCP 的隧道后面
	// 运维只需记住一对端口。但**桌面壳里 3333/tcp 已经是网页**，媒体再抢
	// 同号就会绑不上、静默退化成只有 UDP——所以那里必须显式给 3337。
	TCPPort int
	// ListenHost 是监听地址，空 = 所有接口。
	ListenHost string
	// PublicIP 是 NAT 1:1 的公网地址（穿透/云主机/容器场景）。空 = 用本地候选。
	//
	// 它作为**额外**候选下发，不替换本地候选：容器与 NAT 1:1 部署里本地候选是
	// 172.x（远端连不上），但同机 / 同网段的客户端反而只有本地候选能通——公网
	// IP 回环（hairpin）不是每台路由器都支持。两种候选并存，浏览器自己挑。
	PublicIP string
	// PublicPort 是媒体 UDP 在公网侧的真实端口；0 或与本机 Port 相同表示同号。
	//
	// 路由器 / Docker 把外部端口映射到别的内部端口（`-p 53333:3333/udp`）、
	// FRP 把远端端口转到本机媒体端口时必填：候选里写的是对端能到达的端口，
	// 填成本机端口，对端就是在打一个公网上没人听的端口。
	PublicPort int
	// PublicTCPPort 是媒体 TCP 在公网侧的真实端口；0 或与 TCPPort 相同表示同号。
	PublicTCPPort int
	// DisableTCP 关闭 ICE/TCP 候选。只在确认客户端都能走 UDP 时用。
	DisableTCP bool
	// IncludeLoopback 让本机回环也成为候选（本机开发必须开）。
	IncludeLoopback bool
}

// Engine 持有一对媒体端口（UDP + TCP）以及据此装配的 SettingEngine。
//
// 生命周期归装配层：Media 只拿到 SettingEngine 的拷贝，绝不关闭这些
// listener——关掉它们等于把整台机器的中继能力摘掉。
type Engine struct {
	settings  webrtc.SettingEngine
	udpConn   *net.UDPConn
	tcpLister *net.TCPListener
	tcpMux    ice.TCPMux
	udpMux    ice.UDPMux
	port      int
	tcpPort   int
	// tcpEnabled 在 TCP listener 起不来时是 false，tcpErr 记录原因。降级是
	// 设计好的，但**不能静默**：只转 TCP 的隧道（FRP / 只放行 TCP 的云防火墙）
	// 上，语音与共享会直接不通，日志里只有一句「TCP 未启用」根本查不出来。
	tcpEnabled bool
	tcpErr     error

	// mu 保护下面的对外地址与两个 mux 包装器。它们会在运行时被
	// UpdatePublicEndpoint 改写（家宽重新拨号后公网 IP 会变），读取点在
	// 每次收集 ICE 候选时，必须避免数据竞争。
	mu sync.RWMutex
	// publicIP 是额外下发的公网候选地址（空 = 只用本地候选）。
	publicIP string
	// publicPort / publicTCPPort 是公网侧的对外端口，0 = 与本机同号。
	publicPort    int
	publicTCPPort int
	// udpAdvertiser / tcpAdvertiser 常驻：即便启动时没有公网地址，后续探测
	// 到了也能就地补上，不需要重建 listener 或引擎。
	udpAdvertiser *advertisedUDPMux
	tcpAdvertiser *advertisedTCPMux
}

// NewEngine 绑定媒体端口。
//
// UDP 先绑：它才是媒体流的主路径；TCP 绑不上（同号端口被别的进程占了）
// 只降级成「仅 UDP」，不整体失败——否则一个无关进程就能让屏幕共享起不来。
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
	// 禁用 mDNS：pion 默认把宿主候选的主机名藏成 `<uuid>.local`，浏览器之间
	// 靠 mDNS 解析还能用，但非浏览器客户端（CLI、APP、部分企业网络）解析不了，
	// 候选全部失效。媒体端口本来就要暴露在公网，藏 IP 没有收益。
	engine.settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)

	// 对外端口：0 = 与本机同号（不做端口映射）。
	publicPort := 0
	if options.PublicPort > 0 && options.PublicPort != engine.port {
		publicPort = options.PublicPort
	}
	publicTCPPort := 0
	if engine.tcpEnabled && options.PublicTCPPort > 0 && options.PublicTCPPort != engine.tcpPort {
		publicTCPPort = options.PublicTCPPort
	}

	// 地址改写规则不写进 engine.settings：IP 会在运行时变化，而 SettingEngine
	// 的值拷贝会被 Media 长期持有。规则由 Settings() 在每次取快照时按当前
	// 地址重新生成——这也是 IP 变了不用重启的关键。
	if options.PublicIP != "" {
		if _, ruleErr := mediaAddressRewriteRules(options.PublicIP); ruleErr != nil {
			_ = engine.Close()
			return nil, ruleErr
		}
	}

	// 两个 mux 包装器常驻：advertised 为空时完全透传，探测到公网地址后由
	// UpdatePublicEndpoint 就地填入。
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

// applyAdvertisedLocked 把当前对外地址同步到两个 mux 包装器。调用方需持锁
// 或处于构造期（尚无并发读者）。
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

// UpdatePublicEndpoint 在运行时更新对外地址（家宽重新拨号、DDNS 变更）。
//
// 只改「候选里怎么写」，listener 与已建立的连接都不动：下一次收集候选时
// 新地址才生效，正在传输的会话继续用旧候选，不受影响。
//
// publicPort / publicTCPPort 传 0 表示与本机同号。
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

// mediaAddressRewriteRules 把对外地址编译成一组候选改写规则。
//
// 用 Append 而不是 NAT 1:1 的 Replace：本地候选留着，公网候选**加一条**。
// 容器与 NAT 1:1 部署里本地候选是 172.x（远端连不上），但同机 / 同网段的
// 客户端恰恰只有本地候选能通——公网 IP 回环（hairpin）不是每台路由器都支持，
// 桌面端在本机用 127.0.0.1 打开页面时更是完全依赖回环候选。
//
// 规则保留 UDP4 + TCP4，但不是为了 UDP 的端口：pion 的 UDP mux 候选收集
// 路径不看 Networks，UDP 的对外地址与端口完全由 advertisedUDPMux 提供。
// 保留 TCP4 是必须的——TCP 候选的 IP 只能来自改写，去掉它，UDP 被防火墙
// 拦截时就彻底没有回退通道。代价是端口映射时 UDP 会多一条「公网 IP +
// 本机端口」的候选（公网上没人听，ICE 会很快跳过）。
func mediaAddressRewriteRules(publicIP string) ([]webrtc.ICEAddressRewriteRule, error) {
	// 只认 IP 字面量：地址改写不接受域名，配成域名会在建 PeerConnection 时
	// 才报错，那时共享已经「开播」，界面上只剩黑屏。启动期直接拒绝。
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

// advertisedUDPMux 在 mux 上报的监听地址里补一条「对外 IP:对外端口」。
//
// 端口映射为什么落在这一层：pion 生成宿主候选时，IP 来自地址改写规则、
// 端口来自 mux 的 GetListenAddresses，地址改写没有端口位。补出来的这条
// 只影响「对端该往哪打」，真正的收发包仍然走同一个绑定在本机端口的
// socket——路由器把外部端口转回来时，包正好落在这个 socket 上。
//
// advertised 为空表示没有公网地址，完全透传（等价于没包装）。包装器常驻
// 而不是按需创建：家宽重新拨号后公网地址会变，运行时能就地更新，不必重建
// listener，也不必重启进程。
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

// GetListenAddresses 在真实监听地址之外追加对外地址：本地 / 同网段客户端
// 继续走局域网候选，公网客户端用追加的这条。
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
	// 对外地址只是「候选该怎么写」；交给底层之前换回真实监听地址，
	// 免得底层 mux 的地址校验把它当成非法地址拒掉。
	if advertised := m.current(); advertised != nil && addr != nil && addr.String() == advertised.String() {
		addr = m.listenAddr
	}
	return m.inner.GetConn(ufrag, addr)
}

// advertisedTCPMux 让 TCP 候选多一条「对外端口」的版本。
//
// TCP 候选的端口取自 ICE TCP conn 的 LocalAddr，候选 IP 来自地址改写
// （Append 后每个本机 IP 都会再生成一条公网 IP 的候选）。pion 在收集
// TCP 候选时拿到的是**本机 IP**、拿不到映射后的 IP，所以没法只改「公网
// 那一条」；这里干脆返回两个 conn：一个本机端口、一个对外端口，让两种
// IP 各取所需——局域网走本机端口，公网走映射端口。
// 代价是每个网卡多一条端口错的候选（连不上，ICE 会很快跳过）。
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

// LocalAddr 只用于「这个 mux 绑在哪个 IP」的判断（ICE 用它过滤不可达的
// 被动候选），端口由 conn 决定，这里给监听地址上的 IP 即可。
func (m *advertisedTCPMux) LocalAddr() net.Addr {
	return &net.TCPAddr{}
}

func (m *advertisedTCPMux) GetConnByUfrag(ufrag string, isIPv6 bool, local net.IP) (net.PacketConn, error) {
	return m.inner.GetConnByUfrag(ufrag, isIPv6, local)
}

// GetAllConns 同时给出「本机端口」和「对外端口」两个连接包装。
// 没有公网地址时只给本机那条。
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

// advertisedConn 只覆盖 LocalAddr，其余 I/O 全部走底层连接。
type advertisedConn struct {
	net.PacketConn
	addr net.Addr
}

func (c *advertisedConn) LocalAddr() net.Addr { return c.addr }

// Settings 返回一份 ICE 配置快照，交给 sfu.Media / piikbridge 使用。
//
// 对外地址的改写规则在这里按**当前**公网 IP 生成，而不是在构造时写死在
// engine.settings 里：SettingEngine 是值类型，会被 Media 长期持有，写死的
// 规则在公网 IP 变化后仍会继续下发旧地址（家宽重新拨号后的典型故障）。
// 每次取快照都重新编译规则，正在跑的连接不受影响，新连接自然拿到新 IP。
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
		// pion 拒绝 NAT1To1 与改写规则混用——Engine 内部不会设置 NAT1To1。
		_ = snapshot.SetICEAddressRewriteRules(rules...)
	}
	return snapshot
}

// Port 是实际绑定的媒体 UDP 端口。
func (engine *Engine) Port() int { return engine.port }

// TCPPort 是实际绑定的媒体 TCP 端口（未启用 TCP 时也返回计划值）。
func (engine *Engine) TCPPort() int { return engine.tcpPort }

// TCPEnabled 报告 ICE/TCP 是否可用。
func (engine *Engine) TCPEnabled() bool { return engine.tcpEnabled }

// Close 释放媒体端口。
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

// PublicIP 是额外下发到候选里的公网地址；未配置且尚未探测到时为空。
func (engine *Engine) PublicIP() string {
	engine.mu.RLock()
	defer engine.mu.RUnlock()
	return engine.publicIP
}

// Describe 返回一行人类可读的端口状态（启动日志用）。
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
		// 端口映射时把「对外端口（本机端口）」一起写出来：以前这里只有一个
		// IP，端口转换的部署看到「候选对外地址 1.2.3.4」会以为配好了，
		// 实际下发的是本机端口，公网侧没人听。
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
