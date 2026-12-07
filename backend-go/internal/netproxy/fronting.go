// 域前置（Domain Fronting）出站实现。
//
// 背景：Twitch 的 *.twitch.tv 在国内被 SNI 阻断——TLS ClientHello 里的
// 域名一旦命中规则就被 RST，DNS 污染只是表象。但 Fastly 的映射域名
// （h2.twitch.map.fastly.net / h2-img.twitch.map.fastly.net）持有
// SAN 覆盖 *.twitch.tv 的证书，而它们的 SNI 不在阻断列表里。
//
// 于是把 TLS 的 SNI 换成映射域名、HTTP Host 保持真实域名：审查设备只
// 看得到 SNI，看不到 TLS 加密后的 Host，请求就能直达 Fastly 边缘。
//
// 这不是「随便找个同 IP 的域名」：Fastly 会校验 HTTP Host 是否出现在
// SNI 证书的 SAN 列表里，不匹配直接 421 Misdirected Request。所以映射
// 域名必须是持有目标域名证书的那一个——这是整件事的关键，也是实测中
// 用 static-cdn.jtvnw.net（证书只有 *.jtvnw.net）必然失败的原因。
package netproxy

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// defaultDoHEndpoint 是解析映射域名 IP 的 DoH 入口。
//
// 系统 DNS 对 twitch 系域名普遍被污染，必须走加密解析；实测腾讯 DoH
// 对 Fastly 映射域名返回的是真实地址，阿里 DoH 会回污染结果。
const defaultDoHEndpoint = "https://doh.pub/dns-query"

// FrontingRule 描述一条域前置规则。
type FrontingRule struct {
	// Host 是真实访问的域名，作为 HTTP Host 与证书校验目标。
	Host string
	// SNIs 是 TLS 握手用的伪装域名列表，按顺序降级尝试。
	//
	// 它们必须持有覆盖 Host 的证书，且本身不被阻断。首选中性域名
	// （如 map.fastly.net）伪装性最好，再看 Twitch 自己的映射域名。
	SNIs []string
	// AddrHost 是解析连接 IP 用的域名，留空则用 SNIs[0]。
	//
	// Twitch 的 Host 本身被 DNS 污染，直接解析会拿到 Twitter 的地址，
	// 必须借未被污染的映射域名去拿真实边缘 IP。
	AddrHost string
}

// DoHResolver 用 DoH 解析 A 记录，带进程内缓存。
//
// 映射域名的 IP 会漂移，缓存只压住高频分片请求，不能当永久地址用。
type DoHResolver struct {
	Endpoint string
	Client   *http.Client
	ttl      time.Duration
	cache    sync.Map // host -> dohEntry
}

type dohEntry struct {
	ip     string
	expire time.Time
}

// NewDoHResolver 构造解析器，默认走腾讯 DoH、缓存 5 分钟。
func NewDoHResolver() *DoHResolver {
	return &DoHResolver{
		Endpoint: defaultDoHEndpoint,
		Client:   &http.Client{Timeout: 6 * time.Second},
		ttl:      5 * time.Minute,
	}
}

// Resolve 返回 host 的首个 IPv4 地址。
func (r *DoHResolver) Resolve(ctx context.Context, host string) (string, error) {
	if v, ok := r.cache.Load(host); ok {
		if e, ok := v.(dohEntry); ok && time.Now().Before(e.expire) {
			return e.ip, nil
		}
	}
	endpoint := r.Endpoint
	if endpoint == "" {
		endpoint = defaultDoHEndpoint
	}
	reqURL := endpoint + "?name=" + url.QueryEscape(host) + "&type=A"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/dns-json")

	client := r.Client
	if client == nil {
		client = &http.Client{Timeout: 6 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("DoH 解析 %s 失败: %w", host, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<10))
	if err != nil {
		return "", err
	}
	var parsed struct {
		Answer []struct {
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", fmt.Errorf("DoH 响应解析失败: %w", err)
	}
	for _, a := range parsed.Answer {
		if a.Type == 1 && net.ParseIP(a.Data) != nil && strings.Count(a.Data, ".") == 3 {
			r.cache.Store(host, dohEntry{ip: a.Data, expire: time.Now().Add(r.ttl)})
			return a.Data, nil
		}
	}
	return "", fmt.Errorf("DoH 未解析出 %s 的 A 记录", host)
}

// FrontingTransport 按 Host 路由：命中规则的走域前置，其余交给 base。
type FrontingTransport struct {
	base   http.RoundTripper
	routes map[string]*http.Transport
	doh    *DoHResolver
}

// NewFrontingTransport 构造域前置 transport，base 用于未命中规则的请求。
//
// base 传 nil 时复用 Transport()（带系统代理与环境变量解析），这样
// 域前置与既有出站策略可以共存：Twitch 走域前置，其他站点照旧。
func NewFrontingTransport(rules []FrontingRule, base http.RoundTripper) *FrontingTransport {
	if base == nil {
		base = Transport()
	}
	t := &FrontingTransport{
		base:   base,
		routes: make(map[string]*http.Transport),
		doh:    NewDoHResolver(),
	}
	for _, rule := range rules {
		host := strings.ToLower(strings.TrimSpace(rule.Host))
		if host == "" {
			continue
		}
		var snis []string
		for _, s := range rule.SNIs {
			if s = strings.ToLower(strings.TrimSpace(s)); s != "" {
				snis = append(snis, s)
			}
		}
		if len(snis) == 0 {
			continue
		}
		addrHost := strings.ToLower(strings.TrimSpace(rule.AddrHost))
		if addrHost == "" {
			addrHost = snis[0]
		}
		t.routes[host] = t.newRoute(host, snis, addrHost)
	}
	return t
}

// newRoute 为一条规则建一个独立 transport：DialTLS 解析真实 IP，SNI 按列表降级。
func (t *FrontingTransport) newRoute(host string, snis []string, addrHost string) *http.Transport {
	tr := &http.Transport{
		// 域前置的目的就是绕开本地网络限制直连边缘，不走代理
		Proxy:             nil,
		ForceAttemptHTTP2: false,
		MaxIdleConns:      16,
		IdleConnTimeout:   90 * time.Second,
		DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			// 用未被污染的映射域名解析真实边缘 IP：SNI 只做 TLS 伪装，
			// 直接解析 Host 会拿到污染地址，整条链路会静默超时
			ip, err := t.doh.Resolve(ctx, addrHost)
			if err != nil {
				return nil, err
			}
			var lastErr error
			for _, sni := range snis {
				conn, err := dialFronted(ctx, ip, sni, host)
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr == nil {
				lastErr = errors.New("域前置：没有可用的 SNI")
			}
			return nil, lastErr
		},
	}
	// 禁用 HTTP/2：h2 的 :authority 与 SNI 分离虽在协议上可行，但实测
	// Fastly 对 twitch 的 h2 域前置会断连，HTTP/1.1 稳定
	tr.TLSNextProto = make(map[string]func(string, *tls.Conn) http.RoundTripper)
	return tr
}

// dialFronted 用指定 SNI 连到 ip，并按真实 host 校验证书。
func dialFronted(ctx context.Context, ip, sni, host string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	raw, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(ip, "443"))
	if err != nil {
		return nil, err
	}
	conn := tls.Client(raw, &tls.Config{
		ServerName: sni,
		// SNI 与 Host 不同，默认校验必然失败；改由 VerifyConnection
		// 以真实 Host 为目标校验证书链与 SAN，安全性不打折
		InsecureSkipVerify: true,
		// 不发送 ALPN：只谈 HTTP/1.1（域前置不跑 h2），少一个可被中间盒
		// 识别的指纹；部分网络会对带 ALPN 的 TLS 流量做中间人，握手后拿到
		// 的证书不覆盖 *.twitch.tv，域前置会被误判失败
		NextProtos: nil,
		VerifyConnection: func(cs tls.ConnectionState) error {
			return verifyFrontedCert(cs, host)
		},
	})
	if err := conn.HandshakeContext(ctx); err != nil {
		_ = raw.Close()
		return nil, err
	}
	return conn, nil
}

// verifyFrontedCert 用真实 Host 校验证书链与 SAN。
//
// 不能只看 InsecureSkipVerify：域前置把证书与 Host 的绑定关系交给了
// 我们，必须自己确认这张证书确实由受信 CA 签发、且 SAN 覆盖 Host，
// 否则中间人只要随便给张证书就能冒充 Twitch。
func verifyFrontedCert(cs tls.ConnectionState, host string) error {
	if len(cs.PeerCertificates) == 0 {
		return errors.New("域前置：对端未提供证书")
	}
	opts := x509.VerifyOptions{
		DNSName:       host,
		Intermediates: x509.NewCertPool(),
	}
	for _, cert := range cs.PeerCertificates[1:] {
		opts.Intermediates.AddCert(cert)
	}
	if _, err := cs.PeerCertificates[0].Verify(opts); err != nil {
		return fmt.Errorf("域前置证书校验失败（Host=%s）: %w", host, err)
	}
	return nil
}

// CloseIdleConnections 关闭所有域前置路由与 base 的空闲连接。
//
// 必要性见 proxy 层与 twitch 包的实测：Fastly 边缘对域前置的长连接会在
// 若干次请求后改回 {"errors":[{"message":"service error"}]}，同一请求换
// 新连接就正常。上层命中这类错误时要能主动丢弃连接池，让下一次请求重新
// 握手拿到健康的路由。
func (t *FrontingTransport) CloseIdleConnections() {
	for _, tr := range t.routes {
		tr.CloseIdleConnections()
	}
	if closer, ok := t.base.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

// RoundTrip 实现 http.RoundTripper。
//
// 命中规则时优先域前置；失败则回退到 base（系统代理 / 直连），
// 让「用户本来就有可用代理」的部署方式不会被域前置的单点故障拖死。
func (t *FrontingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil {
		return nil, errors.New("请求缺少 URL")
	}
	host := strings.ToLower(req.URL.Hostname())
	tr, ok := t.routes[host]
	if !ok {
		return t.base.RoundTrip(req)
	}
	resp, err := tr.RoundTrip(req)
	if err == nil {
		return resp, nil
	}
	// 域前置失败：body 可能已被读走，只有能重建时才回退
	if req.GetBody == nil {
		return nil, err
	}
	body, bodyErr := req.GetBody()
	if bodyErr != nil {
		return nil, err
	}
	retry := req.Clone(req.Context())
	retry.Body = body
	return t.base.RoundTrip(retry)
}

// TwitchFrontingRules 是 Twitch 主站与 API 的域前置规则。
//
// SNI 首选 map.fastly.net：它完全不含 twitch 字样，伪装性最强，而连接
// 目标 IP 属于 Twitch 的 Fastly 边缘，握手仍会拿到 *.twitch.tv 证书。
// 后两个是 Twitch 自己的映射域名，作为降级。
//
// api.twitch.tv 走 CloudFront（3.175.x），不在 Fastly 边缘，故不列入；
// GQL 已覆盖取流所需的全部信息。
func TwitchFrontingRules() []FrontingRule {
	return []FrontingRule{
		{
			Host:     "gql.twitch.tv",
			SNIs:     twitchFrontSNIs,
			AddrHost: "h2.twitch.map.fastly.net",
		},
		{
			Host:     "www.twitch.tv",
			SNIs:     twitchFrontSNIs,
			AddrHost: "h2.twitch.map.fastly.net",
		},
	}
}

// twitchFrontSNIs 是 Twitch 可用的伪装 SNI，按伪装性从强到弱排列。
//
// 连接 IP 来自 h2.twitch.map.fastly.net（Twitch 的 Fastly 边缘、解析不被
// 污染），该 IP 上的边缘对任何 SNI 都返回 *.twitch.tv 证书，所以这里可以
// 放心用不含 twitch 字样的 map.fastly.net 打头。
var twitchFrontSNIs = []string{
	"map.fastly.net",
	"h2.twitch.map.fastly.net",
	"h2-img.twitch.map.fastly.net",
}
