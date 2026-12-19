package controller

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTunnelRefreshLimitAndCancellation(t *testing.T) {
	// 退避是为了避开 Cloudflare 的创建限流；测试里不需要真等 14 秒。
	previousBackoff := tunnelRefreshBackoff
	tunnelRefreshBackoff = []time.Duration{0, 0, 0, 0, 0}
	defer func() { tunnelRefreshBackoff = previousBackoff }()
	t.Run("five refreshes after initial candidate", func(t *testing.T) {
		attempts, refreshes := 0, 0
		err := runTunnelRefreshes(context.Background(), func(_ context.Context, index int) error {
			if index != attempts {
				t.Fatalf("unexpected candidate index %d", index)
			}
			attempts++
			return errors.New("HTTP 502")
		}, func(index int, _ error) {
			refreshes++
			if index != refreshes {
				t.Fatalf("unexpected refresh index %d", index)
			}
		})
		if err == nil || attempts != 6 || refreshes != 5 {
			t.Fatalf("attempts=%d refreshes=%d error=%v", attempts, refreshes, err)
		}
	})
	t.Run("stop during refresh prevents another launch", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		attempts := 0
		err := runTunnelRefreshes(ctx, func(context.Context, int) error { attempts++; return errors.New("failed") }, func(int, error) { cancel() })
		if !errors.Is(err, context.Canceled) || attempts != 1 {
			t.Fatalf("a canceled refresh launched another candidate: %d %v", attempts, err)
		}
	})
	t.Run("healthy candidate ends startup retries", func(t *testing.T) {
		attempts := 0
		err := runTunnelRefreshes(context.Background(), func(_ context.Context, index int) error {
			attempts++
			if index < 1 {
				return errors.New("failed")
			}
			return nil
		}, func(int, error) {})
		if err != nil || attempts != 2 {
			t.Fatalf("healthy candidate was replaced: %d %v", attempts, err)
		}
	})
	t.Run("unpublished dns stops without refreshing", func(t *testing.T) {
		attempts, refreshes := 0, 0
		err := runTunnelRefreshes(context.Background(), func(context.Context, int) error {
			attempts++
			return fmt.Errorf("检测超时：%w", errTunnelDNSUnpublished)
		}, func(int, error) { refreshes++ })
		if !errors.Is(err, errTunnelDNSUnpublished) || attempts != 1 || refreshes != 0 {
			t.Fatalf("dns waiting triggered a new tunnel: attempts=%d refreshes=%d error=%v", attempts, refreshes, err)
		}
	})
	t.Run("rate limited exit stops without refreshing", func(t *testing.T) {
		attempts, refreshes := 0, 0
		err := runTunnelRefreshes(context.Background(), func(context.Context, int) error {
			attempts++
			return classifyCloudflaredExit(1, "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed")
		}, func(int, error) { refreshes++ })
		if tunnelFailureCode(err) != "cloudflared_exit_limited" || attempts != 1 || refreshes != 0 {
			t.Fatalf("rate limit triggered more tunnel creation: attempts=%d refreshes=%d error=%v", attempts, refreshes, err)
		}
	})
}

func TestTunnelShortHealthChecks(t *testing.T) {
	// 用短参数跑同一套判定：生产值是 3s/6s/15s，测试没必要真的等。
	cfg := tunnelProbeConfig{
		timeout:  40 * time.Millisecond,
		interval: 10 * time.Millisecond,
		grace:    100 * time.Millisecond,
		deadline: 400 * time.Millisecond,
		failures: 3,
	}
	t.Run("timed out requests are bounded", func(t *testing.T) {
		calls := 0
		started := time.Now()
		_, err := checkTunnelCandidateWith(context.Background(), func(ctx context.Context) (time.Duration, error) { calls++; <-ctx.Done(); return 0, ctx.Err() }, func(error) {}, cfg)
		if err == nil || calls < 3 || time.Since(started) > time.Second {
			t.Fatalf("request budgets were not bounded: calls=%d elapsed=%s error=%v", calls, time.Since(started), err)
		}
	})
	t.Run("repeated failures stop this candidate", func(t *testing.T) {
		calls := 0
		started := time.Now()
		_, err := checkTunnelCandidateWith(context.Background(), func(context.Context) (time.Duration, error) { calls++; return 0, errors.New("HTTP 502") }, func(error) {}, cfg)
		if err == nil || calls < 3 || time.Since(started) > time.Second {
			t.Fatalf("slow or unbounded detection: calls=%d elapsed=%s error=%v", calls, time.Since(started), err)
		}
	})
	t.Run("530 warming only counts against the deadline", func(t *testing.T) {
		calls := 0
		started := time.Now()
		_, err := checkTunnelCandidateWith(context.Background(), func(context.Context) (time.Duration, error) {
			calls++
			return 0, fmt.Errorf("%w（HTTP 530 / 1033）", errTunnelEdgeWarming)
		}, func(error) {}, cfg)
		elapsed := time.Since(started)
		if err == nil || !errors.Is(err, errTunnelEdgeWarming) || calls < 5 || elapsed < cfg.deadline {
			t.Fatalf("warming errors were treated as hard failures: calls=%d elapsed=%s error=%v", calls, elapsed, err)
		}
	})
	t.Run("dns failure is not a hard failure", func(t *testing.T) {
		dnsCfg := cfg
		dnsCfg.deadline = 60 * time.Millisecond
		dnsCfg.grace = 40 * time.Millisecond
		dnsCfg.dnsDeadline = 500 * time.Millisecond
		calls := 0
		latency, err := checkTunnelCandidateWith(context.Background(), func(context.Context) (time.Duration, error) {
			calls++
			if calls <= 8 {
				return 0, fmt.Errorf("公网域名解析失败：%w：lookup x: no such host", errTunnelDNSUnpublished)
			}
			return 10 * time.Millisecond, nil
		}, func(error) {}, dnsCfg)
		if err != nil || latency != 10 || calls < 10 {
			t.Fatalf("dns delay still reached success path: calls=%d latency=%d error=%v", calls, latency, err)
		}
	})
	t.Run("dns unpublished waits for dns deadline", func(t *testing.T) {
		dnsCfg := cfg
		dnsCfg.deadline = 80 * time.Millisecond
		dnsCfg.dnsDeadline = 260 * time.Millisecond
		calls := 0
		started := time.Now()
		_, err := checkTunnelCandidateWith(context.Background(), func(context.Context) (time.Duration, error) {
			calls++
			return 0, fmt.Errorf("公网域名解析失败：%w：lookup x: no such host", errTunnelDNSUnpublished)
		}, func(error) {}, dnsCfg)
		elapsed := time.Since(started)
		if err == nil || !errors.Is(err, errTunnelDNSUnpublished) || calls < 5 || elapsed < dnsCfg.dnsDeadline {
			t.Fatalf("dns waiting did not use its own deadline: calls=%d elapsed=%s error=%v", calls, elapsed, err)
		}
	})
	t.Run("cancel interrupts an in-flight request", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		entered := make(chan struct{})
		result := make(chan error, 1)
		go func() {
			_, err := checkTunnelCandidate(ctx, func(ctx context.Context) (time.Duration, error) { close(entered); <-ctx.Done(); return 0, ctx.Err() }, func(error) {})
			result <- err
		}()
		<-entered
		cancel()
		select {
		case err := <-result:
			if !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
		case <-time.After(time.Second):
			t.Fatal("health request ignored cancellation")
		}
	})
}

func TestTunnelPublicOriginIdentity(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			io.WriteString(w, `{"status":"ok","startedAt":123}`)
		} else {
			io.WriteString(w, "ZViewer fixture")
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := probePublicTunnel(ctx, server.URL, 123, server.Client()); err != nil {
		t.Fatal(err)
	}
	if _, err := probePublicTunnel(ctx, server.URL, 456, server.Client()); err == nil {
		t.Fatal("accepted a different backend generation")
	}
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(502) }))
	defer bad.Close()
	if _, err := probePublicTunnel(ctx, bad.URL, 0, bad.Client()); err == nil || !strings.Contains(err.Error(), "502") {
		t.Fatalf("gateway failure not identified: %v", err)
	}
	warming := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(530) }))
	defer warming.Close()
	if _, err := probePublicTunnel(ctx, warming.URL, 0, warming.Client()); !errors.Is(err, errTunnelEdgeWarming) {
		t.Fatalf("530 should be classified as edge warming: %v", err)
	}
}

func TestTunnelReconnectKeepsPublishedAddress(t *testing.T) {
	c := &Controller{tunnelGeneration: 1, tunnelState: "running", tunnelHealth: "healthy", tunnelURL: "https://same-address.trycloudflare.com"}
	originFailed := c.observeTunnelEvent(1, tunnelEvent{err: "HTTP/2 connection closed"}, false)
	if c.tunnelState != "reconnecting" || c.tunnelHealth != "degraded" {
		t.Fatalf("connection loss remained healthy: %s %s", c.tunnelState, c.tunnelHealth)
	}
	originFailed = c.observeTunnelEvent(1, tunnelEvent{registered: true}, originFailed)
	if c.tunnelState != "running" || c.tunnelURL != "https://same-address.trycloudflare.com" || c.tunnelRefreshCount != 0 {
		t.Fatal("reconnection changed the published tunnel")
	}
	originFailed = c.observeTunnelEvent(1, tunnelEvent{err: "Unable to reach the origin service", origin: true}, originFailed)
	c.observeTunnelEvent(1, tunnelEvent{registered: true}, originFailed)
	if c.tunnelHealth != "degraded" {
		t.Fatal("edge registration hid an unresolved origin error")
	}
}

type tunnelRoundTripFunc func(*http.Request) (*http.Response, error)

func (f tunnelRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestTunnelStopCancelsVersionRequest(t *testing.T) {
	for _, sourceExit := range []bool{false, true} {
		t.Run(fmt.Sprintf("sourceExit=%t", sourceExit), func(t *testing.T) {
			dir := t.TempDir()
			controller, err := New(Options{StateDir: dir, Root: dir, Cipher: plainCipher{}})
			if err != nil {
				t.Fatal(err)
			}
			origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{"status":"ok","startedAt":123}`) }))
			defer origin.Close()
			controller.store.Value.Port = origin.Listener.Addr().(*net.TCPAddr).Port
			controller.store.Value.Https = false
			// 主服务沿用旧配置运行时，隧道也必须读取刚保存的获取源：
			// 保存的源是反代，运行中的 active 还停在 GitHub，用哪个源由 store 决定。
			controller.store.Value.CloudflaredSource = cloudflaredSourceProxy
			active := controller.store.Value.Clone()
			active.CloudflaredSource = cloudflaredSourceGitHub
			controller.active = &active
			if err := os.WriteFile(filepath.Join(dir, "cloudflared.exe"), []byte("never execute this fixture"), 0600); err != nil {
				t.Fatal(err)
			}
			entered := make(chan struct{})
			previous := http.DefaultClient
			http.DefaultClient = &http.Client{Transport: tunnelRoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.String() != cloudflaredSourceURL(cloudflaredSourceProxy, cloudflaredReleaseAPI) {
					t.Errorf("used stale active source for version check: %s", r.URL)
				}
				close(entered)
				<-r.Context().Done()
				return nil, r.Context().Err()
			})}
			defer func() { http.DefaultClient = previous }()
			if _, err := controller.StartTunnel(); err != nil {
				t.Fatal(err)
			}
			select {
			case <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("startup never reached version request")
			}
			started := time.Now()
			if sourceExit {
				controller.stopTunnelForOriginFailure()
			} else if err := controller.StopTunnel(); err != nil {
				t.Fatal(err)
			}
			if time.Since(started) > time.Second {
				t.Fatal("stop did not interrupt blocked version request")
			}
			report := controller.TunnelReport()
			if sourceExit && (report.State != "error" || report.URL != "") {
				t.Fatalf("dead origin remained connected: %+v", report)
			}
			if !sourceExit && report.State != "stopped" {
				t.Fatalf("stop did not finish: %+v", report)
			}
		})
	}
}

// Opt-in real network acceptance: only a disposable HTTPS fixture is exposed.
func TestTunnelHTTP2Live(t *testing.T) {
	exe := os.Getenv("ZVIEWER_TEST_CLOUDFLARED")
	if exe == "" {
		t.Skip("set ZVIEWER_TEST_CLOUDFLARED for live fixture acceptance")
	}
	dir := t.TempDir()
	controller, err := New(Options{StateDir: dir, Root: dir, Cipher: plainCipher{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if t.Failed() {
			for _, event := range controller.events {
				if event.Source == "tunnel" {
					t.Log(event.Message)
				}
			}
		}
	})
	if _, err = controller.certs.Ensure("localhost", ""); err != nil {
		t.Fatal(err)
	}
	paths := controller.certs.Paths()
	cert, err := tls.LoadX509KeyPair(paths.Cert, paths.Key)
	if err != nil {
		t.Fatal(err)
	}
	origin := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			io.WriteString(w, `{"status":"ok","startedAt":123}`)
		} else {
			io.WriteString(w, "isolated ZViewer acceptance")
		}
	}))
	origin.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	origin.StartTLS()
	defer origin.Close()
	config := DefaultConfig()
	config.Port = origin.Listener.Addr().(*net.TCPAddr).Port
	config.Https = true
	controller.tunnelGeneration = 1
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := controller.probeTunnelOrigin(ctx, config); err != nil {
		t.Fatal(err)
	}
	var candidate *tunnelCandidate
	err = runTunnelRefreshes(ctx, func(ctx context.Context, index int) error {
		var err error
		candidate, err = controller.startTunnelCandidate(ctx, 1, config, exe, 123, "", tunnelReadyTimeout)
		return err
	}, func(index int, err error) { t.Logf("startup refresh %d/5: %v", index, err) })
	if err != nil {
		t.Fatal(err)
	}
	defer stopTunnelCandidate(candidate)
	for index := 0; index < 6; index++ {
		probeCtx, probeCancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := probePublicTunnel(probeCtx, candidate.url, 123, http.DefaultClient)
		probeCancel()
		if err != nil {
			t.Fatalf("round trip %d: %v", index, err)
		}
		if err := waitTunnel(ctx, 2*time.Second); err != nil {
			t.Fatal(err)
		}
	}
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, candidate.url+"/", nil)
	response, err := (&http.Client{Timeout: 5 * time.Second}).Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 4096))
	response.Body.Close()
	if err != nil || response.StatusCode != 200 || string(body) != "isolated ZViewer acceptance" {
		t.Fatalf("public homepage did not match HTTPS origin: HTTP %d %q %v", response.StatusCode, body, err)
	}
	t.Logf("HTTP/2 HTTPS fixture passed repeated end-to-end requests; initial probe %d ms", candidate.latencyMs)
}

func TestTunnelRefreshBackoffGrows(t *testing.T) {
	want := []time.Duration{time.Second, 2 * time.Second, 3 * time.Second, 4 * time.Second, 4 * time.Second}
	if len(tunnelRefreshBackoff) != tunnelMaxRefreshes {
		t.Fatalf("backoff covers %d refreshes, want %d", len(tunnelRefreshBackoff), tunnelMaxRefreshes)
	}
	for index, delay := range want {
		if got := tunnelRefreshDelay(index + 1); got != delay {
			t.Fatalf("refresh %d delay=%s, want %s", index+1, got, delay)
		}
	}
	if tunnelRefreshDelay(0) != 0 {
		t.Fatal("the initial candidate must not wait")
	}
	if got := tunnelRefreshDelay(len(want) + 3); got != want[len(want)-1] {
		t.Fatalf("out-of-range refresh delay=%s, want %s", got, want[len(want)-1])
	}
}

func TestTunnelProbeClientHonorsProxyEnv(t *testing.T) {
	client := newTunnelProbeClient()
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("unexpected transport %T", client.Transport)
	}
	if transport.Proxy == nil {
		t.Fatal("probe client must honor HTTP_PROXY/HTTPS_PROXY like cloudflared")
	}
	if transport.DialContext == nil {
		t.Fatal("probe client must dial IPv4 explicitly")
	}
	if client.Timeout != tunnelProbeTimeout {
		t.Fatalf("probe client timeout=%s, want %s", client.Timeout, tunnelProbeTimeout)
	}
}

func TestTunnelProbeAdvice(t *testing.T) {
	if got := tunnelProbeAdvice(nil); got != "" {
		t.Fatalf("nil error should have no advice: %q", got)
	}
	if got := tunnelProbeAdvice(fmt.Errorf("检测超时：%w", errTunnelEdgeWarming)); !strings.Contains(got, "530") {
		t.Fatalf("edge warming advice missing: %q", got)
	}
	if got := tunnelProbeAdvice(fmt.Errorf("检测超时：%w", errTunnelRateLimited)); !strings.Contains(got, "限流") {
		t.Fatalf("rate limit advice missing: %q", got)
	}
	if got := tunnelProbeAdvice(fmt.Errorf("检测超时：%w", errTunnelDNSUnpublished)); !strings.Contains(got, "DNS") || !strings.Contains(got, "固定命名隧道") {
		t.Fatalf("unpublished dns advice missing: %q", got)
	}
	if got := tunnelProbeAdvice(errors.New("公网域名解析失败：lookup x")); !strings.Contains(got, "DNS") {
		t.Fatalf("dns advice missing: %q", got)
	}
	if got := tunnelProbeAdvice(errors.New("cloudflared 提前退出（1）")); got != "" {
		t.Fatalf("unexpected advice for generic error: %q", got)
	}
}

func TestClassifyCloudflaredExit(t *testing.T) {
	// 样本来自 2026.12.0 实测：429 与 5xx 都是退出码 1，只能靠最后一条输出分开。
	cases := []struct {
		name     string
		code     int
		output   string
		wantCode string
		wantText string
	}{
		{"graceful stop", 0, "INF Tunnel server stopped", "cloudflared_exit_closed", "正常结束"},
		{"rate limited", 1, "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed", "cloudflared_exit_limited", "限流"},
		{"provisioning 500", 1, "quick tunnel provisioning failed with status 500: internal error", "cloudflared_exit_rejected", "拒绝"},
		{"dns failure", 1, `ERR failed to connect: dial tcp: lookup region1.v2.argotunnel.com: no such host`, "cloudflared_exit_network", "网络或 DNS"},
		{"tls failure", 1, "ERR x509: certificate signed by unknown authority", "cloudflared_exit_tls", "TLS"},
		{"invalid token", 255, "Provided Tunnel token is not valid.", "cloudflared_exit_args", "令牌"},
		{"flag error", 2, "", "cloudflared_exit_args", "参数"},
		{"ctrl-c on windows", windowsExitControlC, "", "cloudflared_exit_killed", "强制结束"},
		{"access violation", windowsExitAccessViolation, "", "cloudflared_exit_crashed", "崩溃"},
		{"signal on unix", -1, "", "cloudflared_exit_killed", "信号"},
		{"silent exit", 1, "", "cloudflared_exit_unknown", "没有任何错误输出"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyCloudflaredExit(tc.code, tc.output)
			if got.ErrorCode != tc.wantCode {
				t.Fatalf("code=%s, want %s (message=%q)", got.ErrorCode, tc.wantCode, got.Error())
			}
			if !strings.Contains(got.Error(), tc.wantText) {
				t.Fatalf("message %q does not mention %q", got.Error(), tc.wantText)
			}
			if tc.code >= 0 && !strings.Contains(got.Error(), fmt.Sprintf("%d", tc.code)) {
				t.Fatalf("message %q lost exit code %d", got.Error(), tc.code)
			}
		})
	}
}

func TestTunnelFailureCodeSurvivesWrapping(t *testing.T) {
	exit := classifyCloudflaredExit(1, "quick tunnel provisioning failed with status 429")
	wrapped := fmt.Errorf("已自动刷新 5 次，仍无法连通：%w", exit)
	if got := tunnelFailureCode(wrapped); got != "cloudflared_exit_limited" {
		t.Fatalf("wrapped exit code=%q", got)
	}
	if got := tunnelFailureCode(errCloudflaredDownloadIdle); got != cloudflaredDownloadIdleCode {
		t.Fatalf("download idle code=%q", got)
	}
	if got := tunnelFailureCode(errors.New("普通错误")); got != "" {
		t.Fatalf("generic error should have no code: %q", got)
	}
}

func TestTunnelExitSuffixKeepsReason(t *testing.T) {
	original := classifyCloudflaredExit(1, "")
	withSuffix := original.withSuffix("当前地址已失效，未自动更换地址")
	if !strings.HasSuffix(withSuffix.Error(), "当前地址已失效，未自动更换地址") {
		t.Fatalf("suffix missing: %q", withSuffix.Error())
	}
	if original.Suffix != "" {
		t.Fatalf("withSuffix mutated the original: %q", original.Suffix)
	}
}
