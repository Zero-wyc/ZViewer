package controller

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// 建票直连 429 时自动改走系统代理；记住成功线路后下一次优先走代理、不再白吃一次直连 429。
func TestTunnelProvisionRelayFallsBackToProxy(t *testing.T) {
	var directHits, proxyHits int32
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&directHits, 1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"success":false,"errors":[{"code":1015,"message":"You have been rate limited."}]}`)
	}))
	defer direct.Close()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&proxyHits, 1)
		if r.URL.Host == "" {
			t.Errorf("建票请求没有走正向代理（缺少绝对 URL）：%s", r.RequestURI)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"success":true,"result":{"id":"t1","hostname":"demo.trycloudflare.com"}}`)
	}))
	defer proxy.Close()

	oldEndpoint, oldLookup := quickTunnelProvisionEndpoint, systemProxyLookup
	quickTunnelProvisionEndpoint = direct.URL + "/tunnel"
	systemProxyLookup = func() string { return proxy.URL }
	defer func() { quickTunnelProvisionEndpoint, systemProxyLookup = oldEndpoint, oldLookup }()
	for _, key := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"} {
		t.Setenv(key, "")
	}

	relay, err := startTunnelProvisionRelay(nil)
	if err != nil {
		t.Fatalf("启动建票中继失败：%v", err)
	}
	defer relay.Close()

	post := func() (int, string) {
		response, err := http.Post(relay.URL()+"/tunnel", "application/json", nil)
		if err != nil {
			t.Fatalf("请求建票中继失败：%v", err)
		}
		defer response.Body.Close()
		body, _ := io.ReadAll(response.Body)
		return response.StatusCode, string(body)
	}

	if status, body := post(); status != http.StatusOK || !strings.Contains(body, "demo.trycloudflare.com") {
		t.Fatalf("第一次建票应回退代理成功：%d %s", status, body)
	}
	if got := atomic.LoadInt32(&directHits); got != 1 {
		t.Fatalf("直连命中 %d 次，期望 1 次", got)
	}
	if got := atomic.LoadInt32(&proxyHits); got != 1 {
		t.Fatalf("代理命中 %d 次，期望 1 次", got)
	}

	if status, _ := post(); status != http.StatusOK {
		t.Fatalf("第二次建票失败：%d", status)
	}
	if got := atomic.LoadInt32(&directHits); got != 1 {
		t.Fatalf("第二次应优先复用代理线路，直连不该再被打：%d 次", got)
	}
	if got := atomic.LoadInt32(&proxyHits); got != 2 {
		t.Fatalf("代理命中 %d 次，期望 2 次", got)
	}
}

// 代理全挂时把直连的真实 HTTP 响应（429 JSON）原样回传，cloudflared 才能按限流归类。
func TestTunnelProvisionRelayKeepsUpstreamFailure(t *testing.T) {
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"success":false,"errors":[{"code":1015,"message":"rate limited"}]}`)
	}))
	defer direct.Close()

	oldEndpoint, oldLookup := quickTunnelProvisionEndpoint, systemProxyLookup
	quickTunnelProvisionEndpoint = direct.URL + "/tunnel"
	systemProxyLookup = func() string { return "http://127.0.0.1:1" } // 不可用代理
	defer func() { quickTunnelProvisionEndpoint, systemProxyLookup = oldEndpoint, oldLookup }()
	for _, key := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"} {
		t.Setenv(key, "")
	}

	relay, err := startTunnelProvisionRelay(nil)
	if err != nil {
		t.Fatalf("启动建票中继失败：%v", err)
	}
	defer relay.Close()

	response, err := http.Post(relay.URL()+"/tunnel", "application/json", nil)
	if err != nil {
		t.Fatalf("请求建票中继失败：%v", err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(body), "rate limited") {
		t.Fatalf("应原样回传直连的 429 响应：%d %s", response.StatusCode, body)
	}
}

func TestParseWindowsProxyServer(t *testing.T) {
	cases := map[string]string{
		"":                      "",
		"127.0.0.1:7890":        "http://127.0.0.1:7890",
		"http://127.0.0.1:7890": "http://127.0.0.1:7890",
		"http=127.0.0.1:7890;https=127.0.0.1:7891": "http://127.0.0.1:7891",
		"socks=127.0.0.1:7891":                     "socks5://127.0.0.1:7891",
		"ftp://127.0.0.1:21":                       "",
	}
	for input, want := range cases {
		if got := parseWindowsProxyServer(input); got != want {
			t.Fatalf("parseWindowsProxyServer(%q) = %q，期望 %q", input, got, want)
		}
	}
}

// 全线路 429 时原样回传响应体，并记录 Retry-After 供日志提示冷却时间。
func TestTunnelProvisionRelayPassesThroughRateLimitWithRetryAfter(t *testing.T) {
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "2259")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, "error code: 1015")
	}))
	defer direct.Close()

	oldEndpoint, oldLookup := quickTunnelProvisionEndpoint, systemProxyLookup
	quickTunnelProvisionEndpoint = direct.URL + "/tunnel"
	systemProxyLookup = func() string { return "" }
	defer func() { quickTunnelProvisionEndpoint, systemProxyLookup = oldEndpoint, oldLookup }()
	for _, key := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"} {
		t.Setenv(key, "")
	}

	relay, err := startTunnelProvisionRelay(nil)
	if err != nil {
		t.Fatalf("启动建票中继失败：%v", err)
	}
	defer relay.Close()

	response, err := http.Post(relay.URL()+"/tunnel", "application/json", nil)
	if err != nil {
		t.Fatalf("请求建票中继失败：%v", err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(body), "1015") {
		t.Fatalf("应原样回传 429 响应：%d %s", response.StatusCode, body)
	}
	if got := parseRetryAfterSeconds("2259"); got != 2259 {
		t.Fatalf("parseRetryAfterSeconds(2259) = %d", got)
	}
	for _, raw := range []string{"", "0", "-5", "abc"} {
		if got := parseRetryAfterSeconds(raw); got != 0 {
			t.Fatalf("parseRetryAfterSeconds(%q) = %d，期望 0", raw, got)
		}
	}
}
