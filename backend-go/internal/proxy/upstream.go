// Package proxy 是统一的 HTTP 上游媒体代理与 Range 输出实现
//
// 各端点只声明差异项，上游头、Range 与 Content-* 透传、CORS 都由这里统一处理
package proxy

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"zviewer/backend/internal/netproxy"
	"zviewer/backend/internal/netutil"
)

// DefaultProxyUA 是上游请求的默认 UA（桌面 Chrome）
//
// 防盗链源站会按 UA 拒绝 curl 或空 UA，必须给一个像浏览器的
const DefaultProxyUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

// defaultUpstreamTimeout 只覆盖连接与等待响应头，不含 body 传输
const defaultUpstreamTimeout = 30 * time.Second

// passthroughHeaders 是回传给客户端的上游响应头白名单，Set-Cookie、CSP 不透传
var passthroughHeaders = []string{
	"Content-Length",
	"Accept-Ranges",
	"Content-Range",
	"ETag",
	"Last-Modified",
}

// SetWildcardCORS 设置通配 CORS 头
//
// video.src 跨源加载媒体必须有 ACAO:*，否则会被 ORB 阻止；带凭证的请求
// 不能用通配 CORS，那类端点传 CORSGlobal，交给全局 cors 中间件反射 Origin
func SetWildcardCORS(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Range")
	h.Set("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
}

// CORS 取值
const (
	CORSWildcard = "wildcard"
	CORSGlobal   = "global"
)

// UpstreamHeaders 是透传给上游的客户端头
type UpstreamHeaders struct {
	Referer   string
	Origin    string
	UserAgent string
	Cookie    string
	// Extra 追加或覆盖上游请求头
	Extra map[string]string
}

// HTTPOptions 是单次代理的差异项声明
type HTTPOptions struct {
	// URL 上游地址（调用方需已完成校验）
	URL string
	// Headers 透传给上游的客户端头
	Headers UpstreamHeaders
	// CORS 见 CORSWildcard / CORSGlobal，默认 wildcard
	CORS string
	// DefaultContentType 上游未返回 Content-Type 时的默认，默认 application/octet-stream
	DefaultContentType string
	// CacheControl 追加到响应的缓存策略（会自动补 no-transform）
	CacheControl string
	// TimeoutMs 上游请求超时（毫秒），默认 30000；只覆盖等响应头阶段
	TimeoutMs int
	// LogTag 日志前缀，如 "kazumi"
	LogTag string
	// ErrorMessage 502 时的 message 文案
	ErrorMessage string
	// PublicOnly 为 true 时拒绝内网目标和内网重定向（公网数据源必开）
	PublicOnly bool
	// ValidateTarget applies the endpoint's resource policy to every redirect hop.
	ValidateTarget func(*url.URL) error
	// OnUpstreamStatus 可选：上游返回非 2xx 时回调
	// 用于签名直链过期自愈：调用方在此失效自己的直链缓存，下次请求重新换链
	OnUpstreamStatus func(status int)
	// RetryOnStatus 上游返回这些状态码且响应尚未写出时，可调用 RetryURL 取新地址重试一次
	// 用于签名直链在单次 Range 请求内自愈，避免把 401/403/410 直接回给播放器
	RetryOnStatus []int
	// RetryURL 返回新的上游地址；返回 false 或空串时按原响应输出
	RetryURL func(ctx context.Context, status int) (string, bool)
	// RewriteHLSUri 可选：改写 m3u8 里的每一条 URI
	RewriteHLSUri func(uri, playlistURL string) string
	// ManifestCacheTTL > 0 时对点播清单启用进程内短缓存（见 manifestcache.go）。
	// 只应给 Twitch 点播设置：直播清单是滑动窗口，缓存会喂旧清单。
	ManifestCacheTTL time.Duration
	// Client 可选：注入自定义 client（测试用）
	Client *http.Client
}

// ResolveUpstreamURL follows a media gateway's redirects without relaying its
// media body, sharing the proxy's per-hop credential and target policy.
// A final CDN can allow CORS even when the gateway's redirect response does not.
func ResolveUpstreamURL(ctx context.Context, opts HTTPOptions) (string, error) {
	timeout := 10 * time.Second
	if opts.TimeoutMs > 0 {
		timeout = time.Duration(opts.TimeoutMs) * time.Millisecond
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	client := opts.Client
	if client == nil {
		client = defaultClient()
		if opts.PublicOnly {
			client = publicClient
			// Twitch 媒体 CDN：域名解析与坏地址都不同于普通源站，见 twitch_cdn.go
			if isTwitchCDNURL(opts.URL) {
				client = twitchCDNClient
			}
		}
	}
	for _, method := range []string{http.MethodHead, http.MethodGet} {
		req, err := http.NewRequestWithContext(probeCtx, method, opts.URL, nil)
		if err != nil {
			return "", err
		}
		// Servers that reject HEAD get a single-byte GET, closed at headers.
		if method == http.MethodGet {
			req.Header.Set("Range", "bytes=0-0")
		}
		state := newAttemptState(probeCtx, timeout)
		resp, finalURL, err := state.fetch(client, req, opts)
		state.stopTimer()
		if err != nil {
			state.cancel()
			return "", err
		}
		resp.Body.Close()
		state.cancel()
		if method == http.MethodHead && (resp.StatusCode == 405 || resp.StatusCode == 501) {
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return "", fmt.Errorf("media redirect returned HTTP %d", resp.StatusCode)
		}
		return finalURL, nil
	}
	return "", errors.New("media redirect resolution failed")
}

// ProxyHTTPUpstream 代理一个 HTTP 上游资源
//
// 透传 Range 与 Content-Range / Accept-Ranges / Content-Length，开放式 Range
// 收敛为 8MiB 分片；上游非 2xx 透传状态码但不转发正文；超时 504、网络异常 502，
// 客户端断连时立刻中断上游
func ProxyHTTPUpstream(w http.ResponseWriter, r *http.Request, opts HTTPOptions) {
	if opts.CORS == "" {
		opts.CORS = CORSWildcard
	}
	if opts.DefaultContentType == "" {
		opts.DefaultContentType = "application/octet-stream"
	}
	timeout := defaultUpstreamTimeout
	if opts.TimeoutMs > 0 {
		timeout = time.Duration(opts.TimeoutMs) * time.Millisecond
	}
	// 点播清单命中缓存就直接回，省掉 DoH + TLS + 上游往返（实测 0.4~1.9s）。
	// 必须在建连之前查，否则缓存只是省了传输时间。
	if opts.ManifestCacheTTL > 0 && r.Method == http.MethodGet {
		if entry, ok := manifestCacheGet(opts.URL); ok {
			writeCachedManifest(w, r, entry, opts)
			return
		}
		// 预热与播放几乎同时发生：等预热把同一份清单下完，别重复握手
		if AwaitInflightManifest(r.Context(), opts.URL, 6*time.Second) {
			if entry, ok := manifestCacheGet(opts.URL); ok {
				writeCachedManifest(w, r, entry, opts)
				return
			}
		}
	}
	// 预热过的首片：录播首片 1.1MB，链路拥挤时要 5~6s 才下完，
	// 点播放前已经拉进内存的直接吐出来。带 Range 的请求不参与。
	if r.Method == http.MethodGet && r.Header.Get("Range") == "" {
		if entry, ok := segmentCacheGet(opts.URL); ok {
			writeCachedSegment(w, r, entry, opts)
			return
		}
		// 预热还在途中（用户添加影片后立刻点播放）：搭车等它下完，
		// 比自己另起一条下载更快，也不和它抢出口带宽。
		if AwaitInflightSegment(r.Context(), opts.URL, 12*time.Second) {
			if entry, ok := segmentCacheGet(opts.URL); ok {
				writeCachedSegment(w, r, entry, opts)
				return
			}
		}
	}
	client := opts.Client
	if client == nil {
		client = defaultClient()
		if opts.PublicOnly {
			client = publicClient
			// Twitch 媒体 CDN：DoH 解析 + TLS 级多地址重试，见 twitch_cdn.go
			if isTwitchCDNURL(opts.URL) {
				client = twitchCDNClient
			}
		}
	}

	startTime := time.Now()
	var bytesSent int64
	rangeHeader := r.Header.Get("Range")
	requestURL := opts.URL

	logf := func(format string, args ...any) {
		log.Printf("["+opts.LogTag+"] "+format, args...)
	}
	// 流量日志：URL、字节数、耗时，用于定位带宽来源
	traffic := func(label string) {
		logf("proxy %s %s %dms range=%s %s", label, formatBytes(bytesSent),
			time.Since(startTime).Milliseconds(), orDash(rangeHeader), truncateURL(requestURL))
	}
	okLabel := func(status int) string { return strconv.Itoa(status) }

	state := newAttemptState(r.Context(), timeout)
	defer func() {
		state.stopTimer()
		state.cancel()
	}()

	fetchWithDowngrade := func() (*http.Response, string, error) {
		resp, finalURL, err := state.fetch(client, r, opts)
		// https 连不上就降级 http 重试一次，仅限内网目标
		// 覆盖快速失败（ECONNREFUSED、证书错误）与 TLS 握手挂到超时
		if err != nil && shouldDowngradeToHTTP(requestURL) {
			if clientGone(r) {
				return nil, finalURL, err
			}
			state.stopTimer()
			state.cancel()
			requestURL = "http://" + strings.TrimPrefix(requestURL, "https://")
			opts.URL = requestURL
			logf("https 上游失败（%v），降级 http 重试: %s", err, truncateURL(requestURL))
			state = newAttemptState(r.Context(), timeout)
			resp, finalURL, err = state.fetch(client, r, opts)
		}
		return resp, finalURL, err
	}

	resp, finalURL, err := fetchWithDowngrade()
	// 签名直链过期自愈：上游非 2xx 且未写出响应时，取新地址重试一次当前请求
	for retried := 0; err == nil && retried < 1 && opts.RetryURL != nil &&
		retryStatusContains(opts.RetryOnStatus, resp.StatusCode); retried++ {
		newURL, ok := opts.RetryURL(r.Context(), resp.StatusCode)
		if !ok || newURL == "" {
			break
		}
		logf("上游返回 %d，取新地址重试本次请求: %s", resp.StatusCode, truncateURL(newURL))
		resp.Body.Close()
		state.stopTimer()
		state.cancel()
		state = newAttemptState(r.Context(), timeout)
		requestURL = newURL
		opts.URL = newURL
		resp, finalURL, err = fetchWithDowngrade()
	}
	if err != nil {
		switch {
		case clientGone(r):
			traffic("ABORTED")
			return
		case state.timedOut.Load():
			logf("proxy TIMEOUT %s %dms range=%s %s", formatBytes(bytesSent),
				time.Since(startTime).Milliseconds(), orDash(rangeHeader), truncateURL(requestURL))
			writeJSON(w, http.StatusGatewayTimeout, `{"success":false,"message":"上游请求超时"}`)
			return
		default:
			logf("proxy error: %v", err)
			traffic("ERR")
			writeJSON(w, http.StatusBadGateway, fmt.Sprintf(`{"success":false,"message":%s}`, jsonString(opts.ErrorMessage)))
			return
		}
	}
	// 响应头已到，停掉连接阶段的超时
	state.stopTimer()
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		traffic(okLabel(resp.StatusCode))
		if opts.OnUpstreamStatus != nil {
			opts.OnUpstreamStatus(resp.StatusCode)
		}
		if opts.CORS == CORSWildcard {
			SetWildcardCORS(w)
		}
		copyPassthroughHeaders(w.Header(), resp)
		// 错误响应不转发正文：GET 的 Content-Length 置零，HEAD 保留上游表示长度
		if r.Method != http.MethodHead {
			w.Header().Set("Content-Length", "0")
		}
		w.WriteHeader(resp.StatusCode)
		return
	}

	// Range 请求上游返回 206 时必须转发 206，否则前端会当成完整响应，
	// Content-Range 语义丢失
	if opts.CORS == CORSWildcard {
		SetWildcardCORS(w)
	}

	if opts.RewriteHLSUri != nil && r.Method != http.MethodHead && isHLS(resp, finalURL) {
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		if readErr != nil {
			traffic("ERR")
			writeJSON(w, http.StatusBadGateway, fmt.Sprintf(`{"success":false,"message":%s}`, jsonString(opts.ErrorMessage)))
			return
		}
		netproxy.CollectCDNHosts(string(body))
		h := w.Header()
		// 必须带 charset：少了它两端 Content-Type 不一致，播放器对 HLS 的嗅探策略可能不同
		h.Set("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8")
		h.Set("Cache-Control", "private, no-store")
		w.WriteHeader(resp.StatusCode)
		_, _ = io.WriteString(w, rewritePlaylist(string(body), finalURL, opts.RewriteHLSUri))
		return
	}

	// Twitch 清单：登记其中的媒体主机，再原样返回。
	//
	// 房主解析阶段 twitch 包已经登记过一次，但观众端走服务器中转时**不经过**
	// 那条路径：代理第一次见到 CloudFront distribution 域名时学习表还是空的，
	// 拨号退回系统 DNS，而系统 DNS 对这一批域名给的是整组被 RST 的地址。
	// 这里补一次，代价只是读几 KB 清单文本。
	if opts.RewriteHLSUri == nil && r.Method != http.MethodHead &&
		isTwitchCDNURL(finalURL) && isHLS(resp, finalURL) {
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		if readErr != nil {
			traffic("ERR")
			writeJSON(w, http.StatusBadGateway, fmt.Sprintf(`{"success":false,"message":%s}`, jsonString(opts.ErrorMessage)))
			return
		}
		netproxy.CollectCDNHosts(string(body))
		// 只缓存点播清单：直播清单每几秒滚动，缓存会喂旧窗口
		if opts.ManifestCacheTTL > 0 && IsVODManifest(finalURL) {
			manifestCachePut(finalURL, cacheEntry{
				body:   body,
				ctype:  "application/vnd.apple.mpegurl; charset=utf-8",
				status: resp.StatusCode,
				expire: time.Now().Add(opts.ManifestCacheTTL),
			})
		}
		applyResponseHeaders(w.Header(), resp, r, opts.DefaultContentType, opts.CacheControl)
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(body)
		traffic(okLabel(resp.StatusCode))
		return
	}

	applyResponseHeaders(w.Header(), resp, r, opts.DefaultContentType, opts.CacheControl)

	w.WriteHeader(resp.StatusCode)

	if r.Method == http.MethodHead || resp.Body == nil {
		traffic(okLabel(resp.StatusCode))
		return
	}

	copied, copyErr := streamBody(w, resp.Body, &bytesSent)
	if copyErr != nil {
		if clientGone(r) {
			traffic("ABORTED")
			return
		}
		logf("proxy upstream stream error: %v (已发送 %s)", copyErr, formatBytes(copied))
		traffic("ERROR")
		return
	}
	traffic(okLabel(resp.StatusCode))
}

// attemptState 管理一次上游尝试的超时与取消
//
// 超时只覆盖到收到响应头为止：开放式 Range 下载的 body 可能持续数分钟
type attemptState struct {
	ctx      context.Context
	cancel   context.CancelFunc
	timer    *time.Timer
	timedOut atomic.Bool
}

func newAttemptState(parent context.Context, timeout time.Duration) *attemptState {
	ctx, cancel := context.WithCancel(parent)
	s := &attemptState{ctx: ctx, cancel: cancel}
	s.timer = time.AfterFunc(timeout, func() {
		s.timedOut.Store(true)
		cancel()
	})
	return s
}

func (s *attemptState) stopTimer() {
	if s.timer != nil {
		s.timer.Stop()
	}
}

// fetch 发起请求并手动跟随重定向，PublicOnly 时逐跳做 SSRF 校验
func (s *attemptState) fetch(client *http.Client, r *http.Request, opts HTTPOptions) (*http.Response, string, error) {
	maxRedirects := 20
	if opts.PublicOnly {
		// 公网代理固定 5 跳：每一跳都要过 SSRF 检查，跳数越多越难审计
		maxRedirects = 5
	}

	target := opts.URL
	original, err := url.Parse(target)
	if err != nil {
		return nil, target, err
	}
	for hops := 0; hops <= maxRedirects; hops++ {
		parsed, err := url.Parse(target)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" || parsed.User != nil {
			return nil, target, errors.New("非法的代理目标")
		}
		if opts.ValidateTarget != nil {
			if err := opts.ValidateTarget(parsed); err != nil {
				return nil, target, err
			}
		}
		if opts.PublicOnly {
			if err := assertPublicTarget(target); err != nil {
				return nil, target, err
			}
		}
		req, err := http.NewRequestWithContext(s.ctx, r.Method, target, nil)
		if err != nil {
			return nil, target, err
		}
		applyUpstreamHeaders(req, r, opts.Headers)
		if !strings.EqualFold(parsed.Host, original.Host) || parsed.Scheme != original.Scheme {
			// Credentials belong to the original authority, never a redirect's host.
			for _, name := range []string{"Authorization", "Proxy-Authorization", "Cookie", "X-Emby-Token", "X-MediaBrowser-Token", "X-Api-Key"} {
				req.Header.Del(name)
			}
		}

		resp, err := client.Do(req)
		if err != nil {
			return nil, target, err
		}

		if !isRedirect(resp.StatusCode) {
			return resp, target, nil
		}
		location := resp.Header.Get("Location")
		if location == "" {
			return resp, target, nil
		}
		// 丢弃重定向响应体，避免连接泄漏
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()

		next, err := resp.Location()
		if err != nil {
			return nil, target, err
		}
		target = next.String()
	}
	return nil, target, errors.New("上游重定向过多")
}

// defaultClient 是不自动跟随重定向的 client，重定向由 attemptState.fetch 处理
func defaultClient() *http.Client {
	return sharedClient
}

var sharedClient = newProxyClient(false)
var publicClient = newProxyClient(true)

// publicHostCacheTTL 是公网校验结果的缓存时长。
//
// 媒体分片是每秒数个的高频请求，逐片做一次 DNS 会拖慢起播；缓存的是
// 「这个域名解析出的地址都是公网」这个结论，不是连接本身
const publicHostCacheTTL = 5 * time.Minute

type publicHostEntry struct {
	addrs  []net.IPAddr
	expire time.Time
}

var publicHostCache sync.Map

// proxyEndpointHosts 记录「刚刚被选中的代理主机名」。
//
// Transport 用同一个 DialContext 去连代理，而代理通常就在本机或内网
// （127.0.0.1:7890），直接按内网拒绝会把代理本身挡死。目标地址在 Proxy()
// 里已经校验过公网，所以这里只放行「确实是代理」的那一跳
var proxyEndpointHosts sync.Map

// publicIPs 解析 host 并校验其全部地址都是公网，返回解析结果。
//
// 失败不写缓存：DNS 抖动是瞬时的，把失败钉住会让源站长时间不可用
func publicIPs(ctx context.Context, host string) ([]net.IPAddr, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return nil, errors.New("目标没有主机名")
	}
	if v, ok := publicHostCache.Load(host); ok {
		if e, ok := v.(publicHostEntry); ok && time.Now().Before(e.expire) {
			return e.addrs, nil
		}
	}
	if netutil.IsInternalNetworkHost(host) {
		return nil, errors.New("不允许代理内网地址")
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	if len(addrs) == 0 {
		return nil, errors.New("目标没有可用地址")
	}
	for _, a := range addrs {
		if !a.IP.IsGlobalUnicast() || netutil.IsInternalNetworkHost(a.IP.String()) {
			return nil, errors.New("不允许代理内网地址")
		}
	}
	publicHostCache.Store(host, publicHostEntry{addrs: addrs, expire: time.Now().Add(publicHostCacheTTL)})
	return addrs, nil
}

func newProxyClient(publicOnly bool) *http.Client {
	dial := (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment, DialContext: dial,
		ForceAttemptHTTP2: true, MaxIdleConns: 128, MaxIdleConnsPerHost: 32,
		IdleConnTimeout:     90 * time.Second,
		TLSHandshakeTimeout: 15 * time.Second, ExpectContinueTimeout: time.Second,
	}
	if publicOnly {
		// 解析出地址后拨校验过的那个 IP：DNS 只做一次，校验与连接落在同一结果上
		transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			// 连代理的那一跳放行：代理几乎总在本机或内网，目标地址已在
			// Proxy() 里校验完毕，这里放行的不是目标
			if _, ok := proxyEndpointHosts.Load(strings.ToLower(host)); ok {
				return dial(ctx, network, address)
			}
			addrs, err := publicIPs(ctx, host)
			if err != nil {
				return nil, err
			}
			var last error
			for _, ip := range addrs {
				conn, err := dial(ctx, network, net.JoinHostPort(ip.String(), port))
				if err == nil {
					return conn, nil
				}
				last = err
			}
			if last == nil {
				last = errors.New("目标没有可用地址")
			}
			return nil, last
		}
		// 代理：媒体源站（Twitch 这类）常常只有借系统代理/环境变量才连得通，
		// 一律禁代理等于把「服务器在境外或能出网」的部署方式也一起废掉。
		//
		// 代价是走代理时 Transport 不调用上面的 DialContext，代理会自行解析域名，
		// 内网拦截会被整段绕过。所以把校验前移到选择代理之前：解析结果里只要
		// 有一个非公网地址就拒绝，宁可失败也不把请求交给代理。
		//
		// 残余风险：代理侧二次解析理论上可被 DNS rebinding 利用，窗口在 TTL 内。
		// 媒体代理本身就是「取任意公网 URL」，这个量级可接受
		proxyFor := netproxy.ProxyFunc()
		transport.Proxy = func(req *http.Request) (*url.URL, error) {
			proxyURL, err := proxyFor(req)
			if err != nil || proxyURL == nil {
				return proxyURL, err
			}
			if _, err := publicIPs(req.Context(), req.URL.Hostname()); err != nil {
				return nil, err
			}
			// 目标已确认是公网，记下代理主机名，让 DialContext 放行连代理的那一跳
			proxyEndpointHosts.Store(strings.ToLower(proxyURL.Hostname()), struct{}{})
			return proxyURL, nil
		}
	}
	return &http.Client{
		Transport: transport,
		// 关掉自动重定向：需要逐跳检查 Location 是否指向内网
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// applyUpstreamHeaders 构造上游请求头：UA / Referer / Origin / Cookie / Range
func applyUpstreamHeaders(req *http.Request, client *http.Request, h UpstreamHeaders) {
	ua := strings.TrimSpace(h.UserAgent)
	if ua == "" {
		ua = DefaultProxyUA
	}
	req.Header.Set("User-Agent", ua)
	req.Header.Set("Accept", "*/*")
	for k, v := range h.Extra {
		req.Header.Set(k, v)
	}
	if v := strings.TrimSpace(h.Referer); v != "" {
		req.Header.Set("Referer", v)
	}
	if v := strings.TrimSpace(h.Origin); v != "" {
		req.Header.Set("Origin", v)
	}
	if v := strings.TrimSpace(h.Cookie); v != "" {
		req.Header.Set("Cookie", v)
	}
	if v := ClampRangeHeader(client.Header.Get("Range"), MaxRangeChunkBytes); v != "" {
		req.Header.Set("Range", v)
	}
	// 补传协商头才能激活 304：ETag / Last-Modified 已回传给客户端
	if v := client.Header.Get("If-None-Match"); v != "" {
		req.Header.Set("If-None-Match", v)
	}
	if v := client.Header.Get("If-Range"); v != "" {
		req.Header.Set("If-Range", v)
	}
}

// ClampRangeHeader 把客户端的开放式 Range 收敛为有界分片
//
// 只处理 bytes=N-：浏览器 <video> 的探测请求就是开放式，直接透传会让上游
// 一次返回整个文件（数百 MB～数 GB），而客户端拿到元数据后往往立即断开
//
// 显式 end 的 range 必须原样透传：dash.js 的虚拟 MPD 按单个完整 segment 发起
// 显式 Range，4K 下单个 m4s 常有 8–15MB，截断会让 dash.js 反复重试
// 尾部 suffix 与多段 Range 同样原样透传，长度天然有限
func ClampRangeHeader(rangeValue string, maxChunk int64) string {
	raw := strings.TrimSpace(rangeValue)
	if raw == "" || maxChunk <= 0 {
		return raw
	}
	if !strings.HasPrefix(strings.ToLower(raw), "bytes=") {
		return raw
	}
	rest := raw[len("bytes="):]
	// 多段 Range（含逗号）原样透传
	if strings.Contains(rest, ",") {
		return raw
	}
	dash := strings.Index(rest, "-")
	if dash < 0 {
		return raw
	}
	startPart, endPart := strings.TrimSpace(rest[:dash]), strings.TrimSpace(rest[dash+1:])
	// 尾部 suffix（start 为空）原样透传
	if startPart == "" {
		return raw
	}
	start, err := strconv.ParseInt(startPart, 10, 64)
	if err != nil || start < 0 {
		return raw
	}
	// 显式 end：客户端明确所需区间，不截断
	if endPart != "" {
		return raw
	}
	return fmt.Sprintf("bytes=%d-%d", start, start+maxChunk-1)
}

// applyResponseHeaders 写成功响应的头
func applyResponseHeaders(h http.Header, resp *http.Response, client *http.Request, defaultContentType, cacheControl string) {
	// B 站 CDN 偶发把视频标成 application/json，用调用方的 defaultContentType 纠正
	upstreamType := resp.Header.Get("Content-Type")
	contentType := upstreamType
	switch {
	case contentType == "":
		contentType = defaultContentType
	case strings.Contains(strings.ToLower(upstreamType), "application/json") &&
		!strings.Contains(strings.ToLower(defaultContentType), "json"):
		contentType = defaultContentType
	}
	h.Set("Content-Type", contentType)

	for _, name := range passthroughHeaders {
		if name == "Content-Length" && client.Method != http.MethodHead && hasCompressedBody(resp) {
			// 传输层已解压，上游的 Content-Length 是压缩后长度，回传会让客户端等不到字节
			continue
		}
		if v := resp.Header.Get(name); v != "" {
			h.Set(name, v)
		}
	}
	// 上游没给 Accept-Ranges 时默认声明，否则浏览器不会发 Range，变成整文件下载
	if h.Get("Accept-Ranges") == "" {
		h.Set("Accept-Ranges", "bytes")
	}
	// HLS 清单必须 no-store，且要看上游 Content-Type 而不是 URL 后缀。
	//
	// 直播清单是滑动窗口：Twitch 的子清单地址形如 .../v1/playlist/<token>，
	// 不含 .m3u8，只按后缀判断会落到 max-age=300，播放器五分钟内一直拿同一份
	// 旧清单，表现为「播几秒就停、延迟越积越大」。
	if strings.Contains(strings.ToLower(upstreamType), "mpegurl") {
		cacheControl = "private, no-store"
	}
	// 提示反向代理不要缓冲响应体，大体积长连接 Range 流会延迟、超时甚至耗尽内存/磁盘
	h.Set("X-Accel-Buffering", "no")
	h.Set("X-Proxy-Buffering", "no")
	// no-transform 禁止中间代理转换/压缩响应体（如把 video/mp4 当文本处理）
	if cacheControl != "" {
		h.Set("Cache-Control", cacheControl+", no-transform")
	} else {
		h.Set("Cache-Control", "no-transform")
	}
}

// copyPassthroughHeaders 透传语义头，错误响应也要给：416 的 Content-Range 是 RFC 9110 要求的
func copyPassthroughHeaders(h http.Header, resp *http.Response) {
	for _, name := range passthroughHeaders {
		if v := resp.Header.Get(name); v != "" {
			h.Set(name, v)
		}
	}
}

// streamBody 把上游 body 写给客户端，边写边计数并立即 flush
//
// flush 不能省：m3u8 与短 segment 留在缓冲里会让播放端等缓冲填满，起播慢
func streamBody(w http.ResponseWriter, body io.Reader, bytesSent *int64) (int64, error) {
	buf := make([]byte, 128<<10)
	var copied int64
	rc := http.NewResponseController(w)
	for {
		n, readErr := body.Read(buf)
		if n > 0 {
			written, writeErr := w.Write(buf[:n])
			copied += int64(written)
			atomic.AddInt64(bytesSent, int64(written))
			if writeErr != nil {
				return copied, writeErr
			}
			_ = rc.Flush()
		}
		if readErr == io.EOF {
			return copied, nil
		}
		if readErr != nil {
			return copied, readErr
		}
	}
}

// isHLS 判断是否需要改写播放列表
func isHLS(resp *http.Response, finalURL string) bool {
	if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "mpegurl") {
		return true
	}
	lower := strings.ToLower(finalURL)
	return strings.Contains(lower, ".m3u8")
}

// rewritePlaylist 逐行改写 m3u8：注释行只改 URI="..." 属性，其余行整体替换
func rewritePlaylist(playlist, baseURL string, rewrite func(uri, playlistURL string) string) string {
	lines := strings.Split(playlist, "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "#") {
			lines[i] = rewriteTagURIs(line, baseURL, rewrite)
			continue
		}
		lines[i] = rewrite(trimmed, baseURL)
	}
	return strings.Join(lines, "\n")
}

// rewriteTagURIs 处理 #EXT-X-KEY / #EXT-X-MAP 这类带 URI="..." 的标签
func rewriteTagURIs(line, baseURL string, rewrite func(uri, playlistURL string) string) string {
	const marker = `URI="`
	var out strings.Builder
	rest := line
	for {
		idx := strings.Index(rest, marker)
		if idx < 0 {
			out.WriteString(rest)
			return out.String()
		}
		out.WriteString(rest[:idx+len(marker)])
		rest = rest[idx+len(marker):]
		end := strings.IndexByte(rest, '"')
		if end < 0 {
			out.WriteString(rest)
			return out.String()
		}
		out.WriteString(rewrite(rest[:end], baseURL))
		out.WriteByte('"')
		rest = rest[end+1:]
	}
}

// resolveAddresses 是 DNS 解析钩子，单测里替换掉以免依赖真实网络
var resolveAddresses = netutil.ResolveInternalAddresses

// assertPublicTarget 校验目标既不是内网字面量、也不解析到内网
//
// 只看 URL 里的主机名不够：攻击者可以用一个解析到 127.0.0.1 的公网域名
func assertPublicTarget(target string) error {
	parsed, err := url.Parse(target)
	if err != nil {
		return err
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return errors.New("不允许代理内网地址")
	}
	if parsed.User != nil {
		return errors.New("不允许代理内网地址")
	}
	if netutil.IsInternalNetworkHost(parsed.Hostname()) {
		return errors.New("不允许代理内网地址")
	}
	internal, err := resolveAddresses(parsed.Hostname())
	if err != nil {
		// 解析失败不当作内网：DNS 抖动不该把正常请求判成攻击
		return nil
	}
	if len(internal) > 0 {
		return errors.New("不允许代理内网地址")
	}
	return nil
}

// shouldDowngradeToHTTP 判断 https 上游是否值得降级 http 重试，仅限内网目标
func shouldDowngradeToHTTP(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return parsed.Scheme == "https" && netutil.IsInternalNetworkHost(parsed.Hostname())
}

func isRedirect(status int) bool {
	switch status {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	}
	return false
}

// retryStatusContains 判断上游状态是否在可自愈重试列表里
func retryStatusContains(statuses []int, status int) bool {
	for _, candidate := range statuses {
		if candidate == status {
			return true
		}
	}
	return false
}

// clientGone 判断是不是客户端主动断开，此时不该再写任何响应
func clientGone(r *http.Request) bool {
	return r.Context().Err() != nil
}

func hasCompressedBody(resp *http.Response) bool {
	return resp.Uncompressed || resp.Header.Get("Content-Encoding") != ""
}

// writeJSON 写一个已序列化好的 JSON 响应体
//
// 不引 httpx：proxy 包要能被非 HTTP 层独立引用，响应体形状极简
func writeJSON(w http.ResponseWriter, status int, body string) {
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

// jsonString 把 Go 字符串转成 JSON 字面量，只处理引号、反斜杠与换行
func jsonString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func formatBytes(bytes int64) string {
	switch {
	case bytes < 1024:
		return strconv.FormatInt(bytes, 10) + "B"
	case bytes < 1024*1024:
		return fmt.Sprintf("%.1fKB", float64(bytes)/1024)
	case bytes < 1024*1024*1024:
		return fmt.Sprintf("%.2fMB", float64(bytes)/(1024*1024))
	default:
		return fmt.Sprintf("%.2fGB", float64(bytes)/(1024*1024*1024))
	}
}

func orDash(v string) string {
	if v == "" {
		return "-"
	}
	return v
}

func truncateURL(raw string) string {
	if len(raw) <= 100 {
		return raw
	}
	return raw[:100]
}
