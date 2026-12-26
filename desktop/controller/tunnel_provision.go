package controller

// Quick Tunnel 建票中继
//
// cloudflared 的 `tunnel --url` 会先 POST https://api.trycloudflare.com/tunnel 建票据，
// 再连 Cloudflare 边缘。它的建票客户端用的是不带 Proxy 的 http.Transport：
// 不读 HTTPS_PROXY，也不走 Windows 系统代理。国内出口 IP 很容易被 Cloudflare 边缘
// 限流（实测同一台机器直连返回 1015/429，而经系统代理返回 200），于是隧道建不起来。
//
// cloudflared 有隐藏参数 `--quick-service <url>` 可以替换建票服务地址。这里在
// 127.0.0.1 临时起一个 /tunnel 转发：先按直连发，限流/失败时自动改走系统代理
// （Windows Internet 设置）或环境变量代理重试，把上游响应原样回传给 cloudflared。

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 供测试替换：真实建票地址与系统代理探测。
var (
	quickTunnelProvisionEndpoint = "https://api.trycloudflare.com/tunnel"
	systemProxyLookup            = systemProxyURL
)

const (
	tunnelProvisionAttemptTimeout = 8 * time.Second
	tunnelProvisionBodyLimit      = 64 << 10
	tunnelProvisionRespLimit      = 1 << 20
)

type tunnelProvisionRoute struct {
	label string
	proxy string // "" 表示直连；否则是已归一化的代理 URL
}

type tunnelProvisionRelay struct {
	listener   net.Listener
	server     *http.Server
	controller *Controller

	mu     sync.Mutex
	prefer string // 上次成功线路的 proxy（""=直连）
	logged bool
	routes func() []tunnelProvisionRoute // 测试可替换
}

func startTunnelProvisionRelay(c *Controller) (*tunnelProvisionRelay, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	relay := &tunnelProvisionRelay{listener: listener, controller: c}
	relay.server = &http.Server{
		Handler:           http.HandlerFunc(relay.handle),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() { _ = relay.server.Serve(listener) }()
	return relay, nil
}

// URL 是交给 cloudflared `--quick-service` 的地址（不含尾部斜杠）。
func (r *tunnelProvisionRelay) URL() string {
	return "http://" + r.listener.Addr().String()
}

func (r *tunnelProvisionRelay) Close() {
	if r == nil || r.server == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = r.server.Shutdown(ctx)
}

func (r *tunnelProvisionRelay) log(message, level string) {
	if r.controller != nil {
		r.controller.log(message, "tunnel", level)
	}
}

func (r *tunnelProvisionRelay) handle(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodPost || req.URL.Path != "/tunnel" {
		http.NotFound(w, req)
		return
	}
	body, err := io.ReadAll(io.LimitReader(req.Body, tunnelProvisionBodyLimit))
	if err != nil {
		http.Error(w, "quick tunnel provisioning failed: 读取建票请求失败", http.StatusBadRequest)
		return
	}
	status, payload, err := r.provision(req.Context(), body)
	if err != nil {
		http.Error(w, "quick tunnel provisioning failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(payload)
}

// provision 依次尝试各条线路，第一个 2xx 即返回；全军覆没时把最近一次
// 真实 HTTP 响应（例如 Cloudflare 的 429 JSON）回传给 cloudflared，
// 让它的报错与分类逻辑保持不变。
func (r *tunnelProvisionRelay) provision(ctx context.Context, body []byte) (int, []byte, error) {
	routesFn := r.routes
	if routesFn == nil {
		routesFn = tunnelProvisionRoutes
	}
	routes := routesFn()
	if len(routes) == 0 {
		routes = []tunnelProvisionRoute{{label: "直连"}}
	}
	r.mu.Lock()
	prefer := r.prefer
	r.mu.Unlock()
	if prefer != "" {
		routes = preferTunnelRoute(routes, prefer)
	}

	var (
		httpStatus  int
		httpBody    []byte
		retryAfter  string
		lastErr     error
		firstFailed string
	)
	for index, route := range routes {
		if err := ctx.Err(); err != nil {
			lastErr = err
			break
		}
		attemptCtx, cancel := context.WithTimeout(ctx, tunnelProvisionAttemptTimeout)
		status, payload, retry, err := postQuickTunnel(attemptCtx, route.proxy, body)
		cancel()
		if err == nil && status >= 200 && status < 300 {
			r.mu.Lock()
			r.prefer = route.proxy
			fallback := index > 0 && !r.logged
			if fallback {
				r.logged = true
			}
			r.mu.Unlock()
			if fallback {
				reason := firstFailed
				if reason == "" {
					reason = "首条线路失败"
				}
				r.log(fmt.Sprintf("Quick Tunnel 建票%s，已自动改经 %s 创建成功", reason, route.label), "INFO")
			}
			return status, payload, nil
		}
		if err != nil {
			lastErr = err
			if firstFailed == "" {
				firstFailed = fmt.Sprintf("%s失败（%s）", route.label, clipText(err.Error(), 80))
			}
			continue
		}
		if httpStatus == 0 {
			httpStatus, httpBody = status, payload
			firstFailed = fmt.Sprintf("%s返回 HTTP %d", route.label, status)
		}
		if retry != "" && retryAfter == "" {
			retryAfter = retry
		}
		lastErr = fmt.Errorf("%s返回 HTTP %d", route.label, status)
	}
	if httpStatus != 0 {
		if httpStatus == http.StatusTooManyRequests {
			hint := ""
			if seconds := parseRetryAfterSeconds(retryAfter); seconds > 0 {
				hint = fmt.Sprintf("，约 %d 分钟后可重试", (seconds+59)/60)
			}
			r.log(fmt.Sprintf("Cloudflare 建票限流（HTTP 429，全部线路均被限流%s）；可等待冷却、切换系统代理节点或改用固定命名隧道", hint), "WARN")
		}
		return httpStatus, httpBody, nil
	}
	if lastErr == nil {
		lastErr = errors.New("没有可用的建票线路")
	}
	return 0, nil, lastErr
}

// parseRetryAfterSeconds 解析 Retry-After 头里的秒数；缺失或非数字返回 0。
func parseRetryAfterSeconds(raw string) int {
	seconds, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || seconds <= 0 {
		return 0
	}
	return seconds
}

// preferTunnelRoute 把上次成功的代理线路提到最前，避免每次都先吃一次直连 429。
func preferTunnelRoute(routes []tunnelProvisionRoute, prefer string) []tunnelProvisionRoute {
	for index, route := range routes {
		if route.proxy == prefer && index > 0 {
			reordered := make([]tunnelProvisionRoute, 0, len(routes))
			reordered = append(reordered, route)
			for i, other := range routes {
				if i != index {
					reordered = append(reordered, other)
				}
			}
			return reordered
		}
	}
	return routes
}

func postQuickTunnel(ctx context.Context, proxyURL string, body []byte) (int, []byte, string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, quickTunnelProvisionEndpoint, bytes.NewReader(body))
	if err != nil {
		return 0, nil, "", err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", "ZViewerDesktop-TunnelProvision")
	client := newTunnelProvisionClient(proxyURL)
	defer client.CloseIdleConnections()
	response, err := client.Do(request)
	if err != nil {
		return 0, nil, "", err
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(response.Body, tunnelProvisionRespLimit))
	if err != nil {
		return 0, nil, "", err
	}
	return response.StatusCode, payload, response.Header.Get("Retry-After"), nil
}

func newTunnelProvisionClient(proxyURL string) *http.Client {
	transport := &http.Transport{
		TLSHandshakeTimeout:   tunnelProvisionAttemptTimeout,
		ResponseHeaderTimeout: tunnelProvisionAttemptTimeout,
		IdleConnTimeout:       10 * time.Second,
	}
	if proxyURL != "" {
		if parsed, err := url.Parse(proxyURL); err == nil {
			transport.Proxy = http.ProxyURL(parsed)
		}
	}
	return &http.Client{Transport: transport}
}

// tunnelProvisionRoutes 按顺序给出建票线路：直连 → 环境代理 → 系统代理。
func tunnelProvisionRoutes() []tunnelProvisionRoute {
	routes := []tunnelProvisionRoute{{label: "直连"}}
	seen := map[string]bool{}
	add := func(raw, label string) {
		normalized := normalizeProxyURL(raw)
		if normalized == "" || seen[normalized] {
			return
		}
		seen[normalized] = true
		routes = append(routes, tunnelProvisionRoute{label: label + "（" + normalized + "）", proxy: normalized})
	}
	for _, key := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"} {
		if value := strings.TrimSpace(os.Getenv(key)); value != "" {
			add(value, "环境代理")
			break
		}
	}
	if lookup := systemProxyLookup; lookup != nil {
		if value := strings.TrimSpace(lookup()); value != "" {
			add(value, "系统代理")
		}
	}
	return routes
}

// normalizeProxyURL 把 "127.0.0.1:7890" / "socks=..." 这类写法收成可用的代理 URL。
func normalizeProxyURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if !strings.Contains(raw, "://") {
		raw = "http://" + raw
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return ""
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
		return parsed.String()
	case "socks", "socks5", "socks5h":
		parsed.Scheme = "socks5"
		return parsed.String()
	}
	return ""
}

// parseWindowsProxyServer 解析注册表 ProxyServer 的两种写法：
// 单地址 "127.0.0.1:7890"，或按协议 "http=...;https=...;socks=..."。
func parseWindowsProxyServer(server string) string {
	server = strings.TrimSpace(server)
	if server == "" {
		return ""
	}
	if !strings.Contains(server, "=") {
		return normalizeProxyURL(server)
	}
	var https, httpProxy, socks string
	for _, part := range strings.Split(server, ";") {
		key, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "https":
			https = value
		case "http":
			httpProxy = value
		case "socks":
			socks = value
		}
	}
	for _, candidate := range []struct {
		value  string
		scheme string
	}{
		{https, "http"},
		{httpProxy, "http"},
		{socks, "socks5"},
	} {
		value := strings.TrimSpace(candidate.value)
		if value == "" {
			continue
		}
		if !strings.Contains(value, "://") {
			value = candidate.scheme + "://" + value
		}
		if normalized := normalizeProxyURL(value); normalized != "" {
			return normalized
		}
	}
	return ""
}
