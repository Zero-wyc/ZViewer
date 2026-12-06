// Twitch 媒体 CDN 的出站客户端。
//
// 为什么不能复用 publicClient（实测 2026-12）：
//
//   - publicClient 的多 IP 尝试停在 TCP 层。Twitch 的 CloudFront distribution
//     对国内出口的表现是「TCP 能连上，TLS 阶段被 RST」——这类失败发生在
//     DialContext 之后，transport 不会换下一个地址，只能整请求失败；
//   - 它的地址来自系统 DNS。同一个域名系统 DNS 给 18.238.189.x（全部不可用），
//     DoH 给 13.35.218.x（其中可用），两条解析路径的结论完全相反。
//
// 所以这里给 Twitch 媒体域名一套专用 transport：
//   - 直连时用 DoH 拿全部 A 记录，逐个「TCP + TLS 握手」，握手成功才交给
//     transport，失败的地址记入短期黑名单，下次排到最后；
//   - 有系统代理时行为与 publicClient 一致（走代理，不做本地解析）——代理
//     用户本来就不受影响，不该被这套逻辑拖慢。
//
// SSRF 校验与 publicClient 同口径：DoH / 系统 DNS 的地址在拨号前逐个确认公网，
// 选代理前先确认目标解析全是公网地址。
package proxy

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/netproxy"
	"zviewer/backend/internal/netutil"
)

// cdnBadIPTTL 是被 RST 的地址在排序里的降权时长。
//
// 不能是永久黑名单：审查策略随时变化，某些地址过几分钟就恢复。
const cdnBadIPTTL = 90 * time.Second

// cdnBadIPs 记录「host|ip → 降权到期时间」。
var cdnBadIPs sync.Map

// twitchCDNClient 用于 Twitch 媒体清单与分片。
var twitchCDNClient = newTwitchCDNClient()

func newTwitchCDNClient() *http.Client {
	dial := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		// 走代理时由 DialContext 连代理；直连时走 DialTLSContext
		DialContext:         dial.DialContext,
		DialTLSContext:      dialTwitchCDN,
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     90 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second,
		// 我们自己完成 TLS 协商，只谈 HTTP/1.1：CloudFront 的 h2 在国内出口
		// 更容易被干扰，而清单与分片用 1.1 没有任何损失
		ForceAttemptHTTP2: false,
	}
	proxyFor := netproxy.ProxyFunc()
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		proxyURL, err := proxyFor(req)
		if err != nil || proxyURL == nil {
			return proxyURL, err
		}
		if _, err := publicIPs(req.Context(), req.URL.Hostname()); err != nil {
			return nil, err
		}
		proxyEndpointHosts.Store(strings.ToLower(proxyURL.Hostname()), struct{}{})
		return proxyURL, nil
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// dialTwitchCDN 依次尝试 CDN 地址，TLS 握手成功才返回连接。
func dialTwitchCDN(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	host = strings.ToLower(host)

	ips := cdnAddresses(ctx, host)
	if len(ips) == 0 {
		return nil, fmt.Errorf("Twitch CDN %s 没有可用地址", host)
	}

	var lastErr error
	for _, ip := range ips {
		if !isPublicAddr(ip) {
			continue
		}
		conn, err := dialTLSFor(ctx, ip, port, host)
		if err == nil {
			return conn, nil
		}
		markBadCDNIP(host, ip)
		lastErr = err
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("Twitch CDN %s 无公网地址", host)
	}
	return nil, lastErr
}

// dialTLSFor 连一个 IP 并完成 TLS 握手（按真实 host 校验证书）。
func dialTLSFor(ctx context.Context, ip, port, host string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 6 * time.Second, KeepAlive: 30 * time.Second}
	raw, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(ip, port))
	if err != nil {
		return nil, err
	}
	conn := tls.Client(raw, &tls.Config{
		ServerName: host,
		NextProtos: []string{"http/1.1"},
		MinVersion: tls.VersionTLS12,
	})
	handshakeCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	if err := conn.HandshakeContext(handshakeCtx); err != nil {
		_ = raw.Close()
		return nil, err
	}
	return conn, nil
}

// cdnAddresses 返回 host 的候选地址：DoH 结果优先，系统 DNS 结果兜底。
//
// 两点都不能省：DoH 给出的那组里也可能混着坏地址（同一批 A 记录里
// 部分边缘被 RST），系统 DNS 偶尔反而全通——合并去重后交给逐个尝试。
func cdnAddresses(ctx context.Context, host string) []string {
	var out []string
	seen := map[string]bool{}

	add := func(ips []string) {
		for _, ip := range ips {
			if ip == "" || seen[ip] {
				continue
			}
			seen[ip] = true
			out = append(out, ip)
		}
	}

	if netproxy.IsTwitchCDN(host) {
		if ips, err := netproxy.ResolveCDNAll(ctx, host); err == nil {
			add(rankCDNAddrs(host, ips))
		}
	}
	if addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host); err == nil {
		sys := make([]string, 0, len(addrs))
		for _, a := range addrs {
			if v4 := a.IP.To4(); v4 != nil {
				sys = append(sys, v4.String())
			}
		}
		add(rankCDNAddrs(host, sys))
	}
	return out
}

// rankCDNAddrs 把近期握手失败的地址挪到末尾，其余保持原顺序。
func rankCDNAddrs(host string, ips []string) []string {
	if len(ips) < 2 {
		return ips
	}
	now := time.Now()
	good := make([]string, 0, len(ips))
	bad := make([]string, 0, len(ips))
	for _, ip := range ips {
		if v, ok := cdnBadIPs.Load(host + "|" + ip); ok {
			if expire, ok := v.(time.Time); ok && now.Before(expire) {
				bad = append(bad, ip)
				continue
			}
			cdnBadIPs.Delete(host + "|" + ip)
		}
		good = append(good, ip)
	}
	return append(good, bad...)
}

func markBadCDNIP(host, ip string) {
	cdnBadIPs.Store(host+"|"+ip, time.Now().Add(cdnBadIPTTL))
}

// isPublicAddr 与 publicIPs 同口径的公网校验，避免 DoH 结果被拿来做 SSRF。
func isPublicAddr(ip string) bool {
	parsed := net.ParseIP(ip)
	if parsed == nil || !parsed.IsGlobalUnicast() {
		return false
	}
	return !netutil.IsInternalNetworkHost(ip)
}

// isTwitchCDNURL 判断请求目标是否需要走 CDN 客户端。
func isTwitchCDNURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return netproxy.IsTwitchCDN(u.Hostname())
}
