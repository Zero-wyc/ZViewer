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

// warnIfRelayOnlyWithoutPublicAddress 在强制中继且没有对外地址时提前报错
// only 模式下候选只有内网地址，观众会卡在 ICE checking
func warnIfRelayOnlyWithoutPublicAddress(cfg *config.Config, mediaPublicIP string) {
	if cfg == nil || !cfg.ShareSfuOnly() || mediaPublicIP != "" {
		return
	}
	log.Printf("[error] [media] SHARE_SFU_MODE=only 但拿不到对外地址：中继候选只有内网地址，公网观众会卡在 ICE checking（画面一直黑）。请配置 SHARE_MEDIA_PUBLIC_IP（端口不是 1:1 时再加 SHARE_MEDIA_PUBLIC_PORT），或在能出网的环境启动让程序自动探测")
}

// resolveMediaPublicIP 把 SHARE_MEDIA_PUBLIC_IP 归一成 IPv4 字面量
// 地址改写只认 IP，域名会让每次建 PeerConnection 失败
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

// resolveMediaPublicIPOrEmpty 决定媒体候选的对外地址
//
// 来源优先级：SHARE_MEDIA_PUBLIC_IP > 从媒体 UDP 端口探测到的公网地址 > 空
// 必须从媒体端口探测，源端口相同映射回来的端口才有意义；
// 宿主与容器端口不同号时，候选里的端口在公网无人监听
//
// 第二个返回值表示地址是否来自显式配置，显式配置不参与自动复查
func resolveMediaPublicIPOrEmpty(cfg *config.Config) (string, bool) {
	if raw := cfg.ShareMediaPublicIP; raw != "" {
		resolved, err := resolveMediaPublicIP(raw)
		if err == nil {
			// 显式配置也校验可用性：内网或回环地址会原样进候选，公网观众一直黑屏
			// 用 ERROR 点名但不拒绝启动，纯局域网部署是合法形态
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
	// 中继与 STUN 都关掉的纯局域网部署，候选就该是内网地址，不用等 UDP
	if !cfg.ShareSfuEnabled() && cfg.StunPort == 0 {
		return "", false
	}

	stunURLs := piikbridge.DefaultSTUNURLs()
	endpoint, probeErr := stunserver.ProbeEndpoint(
		context.Background(), stunURLs, cfg.ShareMediaPort, stunserver.DefaultDiscoverTimeout)
	if probeErr != nil {
		// 媒体端口被占不代表出网不通，换临时端口只确认一次 IP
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
		// 已声明对外端口：探测到的端口是数据包出 NAT 时临时分配的，与静态映射无关
		log.Printf("[media] 端口映射已配置：本机 %d/udp → 对外 %s:%d/udp（探测到的 %d 属 NAT 临时端口，已忽略）",
			cfg.ShareMediaPort, endpoint.Addr, cfg.ShareMediaPublicPort, endpoint.Port)
	} else if endpoint.Port != 0 && endpoint.Port != cfg.ShareMediaPort {
		// 端口转换：候选下发本机端口，公网侧是另一个端口
		log.Printf("[media] 媒体面自检：公网看到 %s:%d/udp（本机 %d/udp），存在端口转换。远端只能连 %s:%d/udp，没有 1:1 转发到 %d/udp 就会看不到画面；容器请用 -p %d:%d/udp 并在防火墙放行",
			endpoint.Addr, endpoint.Port, cfg.ShareMediaPort,
			endpoint.Addr, cfg.ShareMediaPort, cfg.ShareMediaPort,
			cfg.ShareMediaPort, cfg.ShareMediaPort)
		// 外部端口与内部端口不同的部署必须显式配置，否则候选只能写本机端口
		log.Printf("[media] 若路由器 / Docker / FRP 把外部端口映射到本机 %d/udp（例如 53333→3333），请设置 SHARE_MEDIA_PUBLIC_PORT=53333；媒体 TCP 与 STUN 的对外端口会按同样差值自动推算，需要单独指定时用 SHARE_MEDIA_TCP_PUBLIC_PORT / STUN_PUBLIC_PORT",
			cfg.ShareMediaPort)
	} else if endpoint.Port != 0 {
		log.Printf("[media] 媒体面自检通过：公网看到 %s:%d/udp，与本机端口一致", endpoint.Addr, cfg.ShareMediaPort)
	}
	log.Printf("[media] 未配置 SHARE_MEDIA_PUBLIC_IP，已探测到公网地址 %s，将作为媒体候选对外地址（与实际不符时请显式配置）", endpoint.Addr)
	return endpoint.Addr.String(), false
}

// auditMediaPorts 自检 3334/udp（STUN 是否应答）与 3337/tcp（媒体 TCP 是否监听）
// 两项只证明本进程侧正常，外部映射仍需结合日志里的对外地址判断
func auditMediaPorts(cfg *config.Config, stunServer *stunserver.Server, engine *sfu.Engine) {
	tcpEnabled := engine != nil && engine.TCPEnabled()
	var failures []string
	// 媒体 TCP 起不来时 Describe 已写过原因，这里用 [warn] 标出无回退通道的后果
	if engine != nil && !tcpEnabled && cfg.ShareMediaTCPPort > 0 {
		failures = append(failures, fmt.Sprintf("%d/tcp 未能监听（UDP 被拦截时将没有回退通道）", cfg.ShareMediaTCPPort))
	}
	if stunServer != nil {
		// STUN_HOST 可能绑到具体地址而非 0.0.0.0，回环不一定通，用实际绑定地址自检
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

// discoverMediaPublicIP 是可替换的探测入口，测试用它注入「IP 变了」的场景
var discoverMediaPublicIP = func(ctx context.Context) (netip.Addr, error) {
	return stunserver.DiscoverPublicIP(ctx, piikbridge.DefaultSTUNURLs(), stunserver.DefaultDiscoverTimeout)
}

// refreshMediaAddress 定时复查自动探测到的公网地址
// 探测用临时端口：媒体 UDP 口已被 mux 占用，这里只需要 IP
func refreshMediaAddress(stop <-chan struct{}, cfg *config.Config, engine *sfu.Engine, stunServer *stunserver.Server, publicIPFromConfig bool, onStunChanged func([]string)) {
	if engine == nil || cfg.MediaRefreshInterval <= 0 || publicIPFromConfig {
		return
	}
	ticker := time.NewTicker(cfg.MediaRefreshInterval)
	defer ticker.Stop()
	// 新地址要连续两次复查一致才切换：多出口 NAT 每次探测可能得到不同 IP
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
