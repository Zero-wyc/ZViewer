package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"zviewer/backend/internal/config"
	"zviewer/backend/internal/share/piikbridge"
	"zviewer/backend/internal/share/sfu"
	"zviewer/backend/internal/share/stunserver"
)

// 本文件负责媒体对外地址：公网 IP 解析与周期刷新、STUN/SFU 端口自检、
// only 模式缺少对外地址的启动拦截。它是网络环境适配层，与业务装配解耦。

// warnIfRelayOnlyWithoutPublicAddress 在「强制中继 + 没有对外地址」时提前报错。
//
// only 模式没有任何直连兜底：候选一旦只有内网地址，公网观众的 ICE 会一直
// 停在 checking，界面上就是永远黑屏，而服务端此前一句提示都没有。这是
// 「切了中继也连不上」里唯一还能在开播前拦住的一种，所以用 error 级别。
func warnIfRelayOnlyWithoutPublicAddress(cfg *config.Config, mediaPublicIP string) {
	if cfg == nil || !cfg.ShareSfuOnly() || mediaPublicIP != "" {
		return
	}
	log.Printf("[error] [media] SHARE_SFU_MODE=only 但拿不到对外地址：中继候选只有内网地址，公网观众会卡在 ICE checking（画面一直黑）。请配置 SHARE_MEDIA_PUBLIC_IP（端口不是 1:1 时再加 SHARE_MEDIA_PUBLIC_PORT），或在能出网的环境启动让程序自动探测")
}

// resolveMediaPublicIP 把 SHARE_MEDIA_PUBLIC_IP 归一成 IPv4 字面量。
//
// 地址改写只认 IP：配成域名时 pion 会在每次建 PeerConnection 时失败，而那时
// 共享已经「开播」，界面上只剩黑屏。这里在启动期解析一次，解析不出来就退回
// 自动探测，并留下一条能看懂的日志。
func resolveMediaPublicIP(raw string) (string, error) {
	if ip := net.ParseIP(strings.TrimSpace(raw)); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			return v4.String(), nil
		}
		return "", errors.New("只支持 IPv4")
	}
	addresses, err := net.LookupIP(strings.TrimSpace(raw))
	if err != nil {
		return "", err
	}
	for _, address := range addresses {
		if v4 := address.To4(); v4 != nil {
			return v4.String(), nil
		}
	}
	return "", errors.New("没有解析出 IPv4 地址")
}

// resolveMediaPublicIPOrEmpty 决定媒体候选里的对外地址，并做一次媒体面自检。
//
// 三种来源，优先级从高到低：
//
//  1. `SHARE_MEDIA_PUBLIC_IP`（云主机 / FRP 的显式配置，IP 或域名）；
//  2. 从**媒体 UDP 端口本身**向公共 STUN 探测到的公网地址；
//  3. 都没有（纯局域网，或者出网 UDP 被封）时返回空——候选只有内网地址。
//
// 为什么非要从媒体端口探测：只有源端口就是媒体端口，映射回来的**端口**才有
// 意义。宿主端口与容器端口不同号时，候选里写的端口在公网上没人听，远端一定
// 黑屏——这是这类部署最常见、也最难自查的一种错配，日志里直接点名。
//
// 第二个返回值报告地址是否来自 SHARE_MEDIA_PUBLIC_IP：显式配置由运维保证，
// 不参与自动复查（否则进程会把弹性 IP 换成一个意外地址）。
func resolveMediaPublicIPOrEmpty(cfg *config.Config) (string, bool) {
	if raw := cfg.ShareMediaPublicIP; raw != "" {
		resolved, err := resolveMediaPublicIP(raw)
		if err == nil {
			// 显式配置也必须过一遍可用性校验。以前这里拿到什么就信什么：
			// 配成 192.168.x / 172.x / 127.0.0.1 时日志写着「对外地址=…」，
			// 看上去一切正常，实际候选里只有内网地址，公网观众一直黑屏，
			// 而排查方向会被这条日志带去检查端口映射。按图的说法，这类
			// 地址要在启动期以 ERROR 级别点名，不能只写一行 info。
			//
			// 不拒绝：纯局域网部署（关掉中继与 STUN）本来就该用内网地址，
			// 这是我们支持的一种合法形态。只在旁边把后果说清楚。
			if address, parseErr := netip.ParseAddr(resolved); parseErr == nil && !stunserver.UsablePublicAddr(address) {
				log.Printf("[error] [media] SHARE_MEDIA_PUBLIC_IP=%s 不是公网地址（私网 / 回环 / 链路本地）：它会原样写进媒体候选，只有同网段客户端能连，公网观众（手机 5G、外地电脑）会一直黑屏。局域网部署可忽略；否则改成公网 IP，或留空让程序自动探测",
					resolved)
			} else {
				log.Printf("[media] 媒体候选对外地址=%s（来自 SHARE_MEDIA_PUBLIC_IP）", resolved)
			}
			return resolved, true
		}
		log.Printf("[media] SHARE_MEDIA_PUBLIC_IP=%q 不可用（%v），改为自动探测", raw, err)
	}
	// 关掉中继又关掉 STUN 的纯局域网部署：候选就该是内网地址，不值得等 UDP。
	if !cfg.ShareSfuEnabled() && cfg.StunPort == 0 {
		return "", false
	}

	stunURLs := piikbridge.DefaultSTUNURLs()
	endpoint, probeErr := stunserver.ProbeEndpoint(
		context.Background(), stunURLs, cfg.ShareMediaPort, stunserver.DefaultDiscoverTimeout)
	if probeErr != nil {
		// 媒体端口被占用不代表出网不通（端口上有别的进程时也会绑失败），
		// 换临时端口再确认一次 IP——它至少能救「容器里只有内网候选」这件事。
		log.Printf("[media] 从媒体端口 %d/udp 探测公网地址失败（%v），改用临时端口只探测 IP",
			cfg.ShareMediaPort, probeErr)
		addr, fallbackErr := stunserver.DiscoverPublicIP(
			context.Background(), stunURLs, stunserver.DefaultDiscoverTimeout)
		if fallbackErr != nil {
			log.Printf("[media] 未探测到公网地址（%v）：媒体候选只有内网地址，公网客户端（手机 5G / 外地电脑）会连不上屏幕共享与语音；请配置 SHARE_MEDIA_PUBLIC_IP", fallbackErr)
			return "", false
		}
		endpoint = stunserver.Endpoint{Addr: addr}
	}
	if !stunserver.UsablePublicAddr(endpoint.Addr) {
		log.Printf("[media] 探测到的地址 %s 不是可用公网地址：媒体候选只有内网地址，公网客户端会连不上屏幕共享与语音；请配置 SHARE_MEDIA_PUBLIC_IP", endpoint.Addr)
		return "", false
	}

	if cfg.ShareMediaPublicPort != 0 {
		// 已经声明了对外端口：探测到的端口是数据包出 NAT 时被临时分配的，
		// 与路由器上那条静态映射是两个互不相干的端口，不能拿它做判断。
		log.Printf("[media] 端口映射已配置：本机 %d/udp → 对外 %s:%d/udp（探测到的 %d 属 NAT 临时端口，已忽略）",
			cfg.ShareMediaPort, endpoint.Addr, cfg.ShareMediaPublicPort, endpoint.Port)
	} else if endpoint.Port != 0 && endpoint.Port != cfg.ShareMediaPort {
		// 端口转换：候选里下发的是本机端口，公网侧却是另一个端口。
		// 家庭路由的对称 NAT 也会走到这里（没有端口转发时本来就外网不可达），
		// 所以措辞只陈述事实 + 给出改法，不当作错误。
		log.Printf("[media] 媒体面自检：公网看到 %s:%d/udp（本机 %d/udp），存在端口转换。远端只能连 %s:%d/udp，没有 1:1 转发到 %d/udp 就会看不到画面；容器请用 -p %d:%d/udp 并在防火墙放行",
			endpoint.Addr, endpoint.Port, cfg.ShareMediaPort,
			endpoint.Addr, cfg.ShareMediaPort, cfg.ShareMediaPort,
			cfg.ShareMediaPort, cfg.ShareMediaPort)
		// 这一条是给「外部端口 != 内部端口」的部署的：路由器端口转发、
		// Docker 的 53333:3333、FRP / nps 的远端端口映射都属此类。
		// 不显式配置时，候选里只能写本机端口，公网侧必然打不通。
		log.Printf("[media] 若路由器 / Docker / FRP 把外部端口映射到本机 %d/udp（例如 53333→3333），请设置 SHARE_MEDIA_PUBLIC_PORT=53333；媒体 TCP 与 STUN 的对外端口会按同样差值自动推算，需要单独指定时用 SHARE_MEDIA_TCP_PUBLIC_PORT / STUN_PUBLIC_PORT",
			cfg.ShareMediaPort)
	} else if endpoint.Port != 0 {
		log.Printf("[media] 媒体面自检通过：公网看到 %s:%d/udp，与本机端口一致", endpoint.Addr, cfg.ShareMediaPort)
	}
	log.Printf("[media] 未配置 SHARE_MEDIA_PUBLIC_IP，已探测到公网地址 %s，将作为媒体候选对外地址（与实际不符时请显式配置）", endpoint.Addr)
	return endpoint.Addr.String(), false
}

// auditMediaPorts 自检媒体面的另外两个端口。
//
// 3333/udp 的公网可达性在 resolveMediaPublicIPOrEmpty 里已经探过；这里补
// 3334/udp（STUN 是否真的应答）与 3337/tcp（媒体 TCP 是否真的在监听）。
// 两项都只证明「本进程这一侧没问题」——外部映射对不对仍然只能靠日志里的
// 对外地址与端口提示判断，但至少不会再出现「端口没起来、日志却说通过」。
func auditMediaPorts(cfg *config.Config, stunServer *stunserver.Server, engine *sfu.Engine) {
	tcpEnabled := engine != nil && engine.TCPEnabled()
	var failures []string
	// 媒体 TCP 起不来时，Describe 里已经写了原因，但那是普通日志；这里用
	// [warn] 把它和「UDP 被拦截就彻底没有回退通道」的后果绑在一起。
	if engine != nil && !tcpEnabled && cfg.ShareMediaTCPPort > 0 {
		failures = append(failures, fmt.Sprintf("%d/tcp 未能监听（UDP 被拦截时将没有回退通道）", cfg.ShareMediaTCPPort))
	}
	if stunServer != nil {
		// STUN_HOST 可能绑到某个具体地址（不是 0.0.0.0），回环不一定通；
		// 用实际绑定地址自检，避免把「绑对了」误报成「没应答」。
		host := "127.0.0.1"
		if addr := stunServer.LocalAddr(); addr != nil && addr.IP != nil && !addr.IP.IsUnspecified() {
			host = addr.IP.String()
		}
		url := fmt.Sprintf("stun:%s", net.JoinHostPort(host, strconv.Itoa(stunServer.Port())))
		if _, err := stunserver.ProbeEndpoint(context.Background(), []string{url}, 0, time.Second); err != nil {
			failures = append(failures, fmt.Sprintf("%d/udp STUN 无应答（%v）", stunServer.Port(), err))
		}
	}
	if tcpEnabled && cfg.ShareMediaTCPPort > 0 {
		address := net.JoinHostPort("127.0.0.1", strconv.Itoa(cfg.ShareMediaTCPPort))
		conn, err := net.DialTimeout("tcp4", address, time.Second)
		if err != nil {
			failures = append(failures, fmt.Sprintf("%d/tcp 连不上（%v）", cfg.ShareMediaTCPPort, err))
		} else {
			_ = conn.Close()
		}
	}
	if len(failures) > 0 {
		log.Printf("[warn] [media] 媒体面自检未通过：%s。局域网可能还能看，但公网观众大概率连不上，请检查端口映射与防火墙",
			strings.Join(failures, "；"))
		return
	}
	parts := []string{fmt.Sprintf("%d/udp", cfg.ShareMediaPort)}
	if stunServer != nil {
		parts = append(parts, fmt.Sprintf("%d/udp(STUN)", stunServer.Port()))
	}
	if tcpEnabled && cfg.ShareMediaTCPPort > 0 {
		parts = append(parts, fmt.Sprintf("%d/tcp", cfg.ShareMediaTCPPort))
	}
	log.Printf("[media] 媒体面自检通过：%s 均可用", strings.Join(parts, "、"))
}

// discoverMediaPublicIP 是可替换的探测入口：测试用它注入「IP 变了」的场景，
// 真机上就是一次临时端口的 STUN 探测。
var discoverMediaPublicIP = func(ctx context.Context) (netip.Addr, error) {
	return stunserver.DiscoverPublicIP(ctx, piikbridge.DefaultSTUNURLs(), stunserver.DefaultDiscoverTimeout)
}

// refreshMediaAddress 定时复查自动探测到的公网地址。
//
// 为什么用临时端口而不是媒体端口：媒体 UDP 口已经被本进程的 mux 绑着，
// 再绑一次必然失败。这里只需要 IP（端口映射由 SHARE_MEDIA_PUBLIC_PORT /
// SHARE_MEDIA_TCP_PUBLIC_PORT 表达），临时端口足够。
func refreshMediaAddress(stop <-chan struct{}, cfg *config.Config, engine *sfu.Engine, stunServer *stunserver.Server, publicIPFromConfig bool, onStunChanged func([]string)) {
	if engine == nil || cfg.MediaRefreshInterval <= 0 || publicIPFromConfig {
		return
	}
	ticker := time.NewTicker(cfg.MediaRefreshInterval)
	defer ticker.Stop()
	// pending 是「已经看到一次、但还没被下一次复查确认」的新地址。
	//
	// 为什么要求连续两次一致：多出口 NAT / 负载均衡的出口地址池会让每一次
	// 探测都得到不同 IP（实测同一次运行里就出现过三个）。直接采用单次结果
	// 会让候选每隔一个周期抖一次，比不刷新更糟。真实的家宽重拨只发生一次，
	// 代价是多等一个周期。
	pending := ""
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		}
		addr, err := discoverMediaPublicIP(context.Background())
		if err != nil {
			log.Printf("[media] 公网地址复查失败：%v（继续使用 %s）", err, engine.PublicIP())
			continue
		}
		if !stunserver.UsablePublicAddr(addr) {
			continue
		}
		oldIP := engine.PublicIP()
		newIP := addr.String()
		if newIP == oldIP {
			pending = ""
			continue
		}
		if newIP != pending {
			pending = newIP
			log.Printf("[media] 公网地址探测到 %s（当前 %s），下一次复查仍一致才切换", newIP, oldIP)
			continue
		}
		if err := engine.UpdatePublicEndpoint(newIP, cfg.ShareMediaPublicPort, cfg.ShareMediaTCPPublicPort); err != nil {
			log.Printf("[media] 更新公网地址失败：%v", err)
			continue
		}
		if stunServer != nil && cfg.StunPublicHost == "" {
			stunServer.SetPublicHost(newIP)
			if onStunChanged != nil {
				onStunChanged(stunServer.URLs())
			}
		}
		pending = ""
		log.Printf("[media] 公网地址已更新 %s → %s：新连接将使用新候选，无需重启", oldIP, newIP)
	}
}
