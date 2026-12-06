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

// cdnHedgeDelay 是并发拨号时相邻两个地址的启动间隔。
//
// 取 120ms：正常握手 ~90ms，等于「前一个 IP 明显没戏了才启动下一个」，
// 而坏地址要 200ms~1.2s 才失败，这时后面的连接早已建立。
const cdnHedgeDelay = 120 * time.Millisecond

// dialTwitchCDN 并发尝试 CDN 地址，首个 TLS 握手成功的连接胜出。
//
// 串行尝试的问题是等待放大：一批 A 记录里常混着被 RST 的边缘（实测单个
// 地址要 200ms~1.2s 才失败），四个全坏时串行就是近 2s 的纯等待，而其中
// 可用的那个排在第 5 位。并发只付「最快成功者」的代价。
func dialTwitchCDN(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	host = strings.ToLower(host)

	ips := make([]string, 0, 8)
	for _, ip := range cdnAddresses(ctx, host) {
		if isPublicAddr(ip) {
			ips = append(ips, ip)
		}
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("Twitch CDN %s 没有可用地址", host)
	}
	if len(ips) == 1 {
		return dialTLSFor(ctx, ips[0], port, host)
	}

	// 每个地址一个 goroutine，按 cdnHedgeDelay 依次启动；全部结果都回读到
	// 才算失败，避免「先失败的那个」把后面还有希望的连接提前判死。
	raceCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	type dialResult struct {
		conn net.Conn
		ip   string
		err  error
	}
	results := make(chan dialResult, len(ips))
	go func() {
		for i, ip := range ips {
			if i > 0 {
				select {
				case <-raceCtx.Done():
					return
				case <-time.After(cdnHedgeDelay):
				}
			}
			go func(ip string) {
				conn, err := dialTLSFor(raceCtx, ip, port, host)
				results <- dialResult{conn: conn, ip: ip, err: err}
			}(ip)
		}
	}()

	var lastErr error
	for range ips {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case r := <-results:
			if r.err == nil {
				// 其余在途连接由 cancel 收走，已建立的连接不受影响
				return r.conn, nil
			}
			markBadCDNIP(host, r.ip)
			lastErr = r.err
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("Twitch CDN %s 无可用地址", host)
	}
	return nil, lastErr
}

// cdnSessionCache 复用 TLS 会话票据。
//
// 分片请求是长连接复用的，但清单、切清晰度、换分片主机会新建连接；没有
// 票据缓存时每次都要完整握手 + 证书链校验。CloudFront 支持 TLS1.3 PSK
// 恢复，命中后省一次证书验证与部分握手开销。
var cdnSessionCache = tls.NewLRUClientSessionCache(64)

// dialTLSFor 连一个 IP 并完成 TLS 握手（按真实 host 校验证书）。
func dialTLSFor(ctx context.Context, ip, port, host string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 6 * time.Second, KeepAlive: 30 * time.Second}
	raw, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(ip, port))
	if err != nil {
		return nil, err
	}
	conn := tls.Client(raw, &tls.Config{
		ServerName:         host,
		NextProtos:         []string{"http/1.1"},
		MinVersion:         tls.VersionTLS12,
		ClientSessionCache: cdnSessionCache,
	})
	handshakeCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	if err := conn.HandshakeContext(handshakeCtx); err != nil {
		_ = raw.Close()
		return nil, err
	}
	return conn, nil
}

// cdnDoHDeadline 是等待 DoH 的上限：超过就先用系统 DNS 的结果上网，
// DoH 结果仍会写入缓存供下一次连接使用。
const cdnDoHDeadline = 1200 * time.Millisecond

// cdnAddresses 返回 host 的候选地址：DoH 结果优先，系统 DNS 兜底。
//
// 两条解析路径必须都走，且**不能以「是不是已登记的 Twitch 主机」为前提**：
// 往期直播的分片落在 CloudFront distribution 上，域名首次出现时学习表还是
// 空的，一旦因此在 DoH 分支前就返回，就只剩系统 DNS —— 而系统 DNS 对这一
// 批域名给的是整组被 RST 的地址（实测 2026-12：18.238.189.x 全军覆没，
// DoH 的 13.35.218.x 正常）。这正是「不挂代理播不了录播」的现场。
//
// 两个查询并发：DoH 超时（6s）时系统 DNS 的可用结果不会再被拖住。
func cdnAddresses(ctx context.Context, host string) []string {
	type lookup struct{ ips []string }

	dohCh := make(chan lookup, 1)
	sysCh := make(chan lookup, 1)

	go func() {
		ips, err := netproxy.ResolveCDNAll(ctx, host)
		if err != nil {
			ips = nil
		}
		dohCh <- lookup{ips: ips}
	}()
	go func() {
		addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		if err != nil {
			sysCh <- lookup{}
			return
		}
		sys := make([]string, 0, len(addrs))
		for _, a := range addrs {
			if v4 := a.IP.To4(); v4 != nil {
				sys = append(sys, v4.String())
			}
		}
		sysCh <- lookup{ips: sys}
	}()

	var dohIPs, sysIPs []string
	// DoH 优先且阻塞等待（热态走缓存 0ms，冷态 ~250ms）：系统 DNS 对这一批
	// 域名给的是坏地址，抢在 DoH 前面用它会直接失败。
	select {
	case l := <-dohCh:
		dohIPs = l.ips
	case <-ctx.Done():
		return nil
	case <-time.After(cdnDoHDeadline):
	}
	// 系统 DNS 已经在途，到没到都不再等（不阻塞热态路径）；到了就作为额外
	// 候选补上，多一个可试的地址没有坏处，并发拨号里坏地址不会拖慢。
	select {
	case l := <-sysCh:
		sysIPs = l.ips
	default:
	}

	out := make([]string, 0, len(dohIPs)+len(sysIPs))
	seen := map[string]bool{}
	add := func(ips []string) {
		for _, ip := range rankCDNAddrs(host, ips) {
			if ip == "" || seen[ip] {
				continue
			}
			seen[ip] = true
			out = append(out, ip)
		}
	}
	add(dohIPs)
	add(sysIPs)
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
	return netproxy.IsTwitchMediaHost(u.Hostname())
}
