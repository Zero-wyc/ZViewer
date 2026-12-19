package controller

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

func resetTunnelDNSCache() {
	tunnelDNSCache.mu.Lock()
	tunnelDNSCache.m = map[string]tunnelDNSCacheEntry{}
	tunnelDNSCache.mu.Unlock()
}

func buildTunnelDNSReply(t *testing.T, query []byte, ips [][4]byte, rcode dnsmessage.RCode) []byte {
	t.Helper()
	var parser dnsmessage.Parser
	header, err := parser.Start(query)
	if err != nil {
		t.Fatal(err)
	}
	question, err := parser.Question()
	if err != nil {
		t.Fatal(err)
	}
	builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{
		ID:                 header.ID,
		Response:           true,
		RecursionAvailable: true,
		RCode:              rcode,
	})
	builder.EnableCompression()
	if err := builder.StartQuestions(); err != nil {
		t.Fatal(err)
	}
	if err := builder.Question(question); err != nil {
		t.Fatal(err)
	}
	if rcode == dnsmessage.RCodeSuccess && len(ips) > 0 {
		if err := builder.StartAnswers(); err != nil {
			t.Fatal(err)
		}
		for _, ip := range ips {
			if err := builder.AResource(dnsmessage.ResourceHeader{
				Name:  question.Name,
				Type:  dnsmessage.TypeA,
				Class: dnsmessage.ClassINET,
				TTL:   60,
			}, dnsmessage.AResource{A: ip}); err != nil {
				t.Fatal(err)
			}
		}
	}
	msg, err := builder.Finish()
	if err != nil {
		t.Fatal(err)
	}
	return msg
}

func TestTunnelProbeWaitBackoff(t *testing.T) {
	want := []time.Duration{400 * time.Millisecond, time.Second, 2 * time.Second, 5 * time.Second, 5 * time.Second}
	for round, expected := range want {
		if got := tunnelProbeWait(defaultTunnelProbeConfig, round); got != expected {
			t.Fatalf("round %d wait=%s, want %s", round, got, expected)
		}
	}
	short := tunnelProbeConfig{interval: 10 * time.Millisecond}
	if got := tunnelProbeWait(short, 3); got != 10*time.Millisecond {
		t.Fatalf("配置无 backoffs 时应沿用 interval，实际 %s", got)
	}
}

func TestResolveTunnelIPv4UsesDoHAndCaches(t *testing.T) {
	resetTunnelDNSCache()
	defer resetTunnelDNSCache()
	previousEndpoints := tunnelDoHEndpoints
	previousTTL := tunnelDNSPositiveTTL
	previousTimeout := tunnelDoHTimeout
	defer func() {
		tunnelDoHEndpoints = previousEndpoints
		tunnelDNSPositiveTTL = previousTTL
		tunnelDoHTimeout = previousTimeout
	}()
	tunnelDNSPositiveTTL = time.Minute
	tunnelDoHTimeout = time.Second
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read query: %v", err)
			http.Error(w, "bad", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(buildTunnelDNSReply(t, body, [][4]byte{{203, 0, 113, 42}}, dnsmessage.RCodeSuccess))
	}))
	defer server.Close()
	tunnelDoHEndpoints = []string{server.URL}

	ips, err := resolveTunnelIPv4(context.Background(), "demo-abc.trycloudflare.com")
	if err != nil {
		t.Fatal(err)
	}
	if len(ips) != 1 || ips[0].String() != "203.0.113.42" {
		t.Fatalf("unexpected DoH resolution: %v", ips)
	}
	if _, err := resolveTunnelIPv4(context.Background(), "demo-abc.trycloudflare.com"); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatalf("positive DoH result was not cached: calls=%d", calls.Load())
	}
}

func TestResolveTunnelIPv4ReportsNXDomain(t *testing.T) {
	resetTunnelDNSCache()
	defer resetTunnelDNSCache()
	previousEndpoints := tunnelDoHEndpoints
	previousTimeout := tunnelDoHTimeout
	defer func() {
		tunnelDoHEndpoints = previousEndpoints
		tunnelDoHTimeout = previousTimeout
	}()
	tunnelDoHTimeout = time.Second
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/dns-message")
		_, _ = w.Write(buildTunnelDNSReply(t, body, nil, dnsmessage.RCodeNameError))
	}))
	defer server.Close()
	tunnelDoHEndpoints = []string{server.URL}

	_, err := resolveTunnelIPv4(context.Background(), "pending.trycloudflare.com")
	if !errors.Is(err, errTunnelDNSUnpublished) {
		t.Fatalf("NXDOMAIN should be classified as unpublished DNS: %v", err)
	}
	var dnsErr *net.DNSError
	if !errors.As(err, &dnsErr) || !dnsErr.IsNotFound {
		t.Fatalf("should keep *net.DNSError for probe classification: %v", err)
	}
	if !strings.Contains(err.Error(), "域名解析失败") {
		t.Fatalf("message lost context: %v", err)
	}
}

func TestDialTunnelContextSupportsIPv6ProxyLiteral(t *testing.T) {
	listener, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("IPv6 loopback unavailable: %v", err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})}
	go server.Serve(listener)
	defer server.Close()

	conn, err := dialTunnelContext(context.Background(), &net.Dialer{Timeout: time.Second}, listener.Addr().String())
	if err != nil {
		t.Fatalf("IPv6 literal dial failed (old tcp4 forcing bug): %v", err)
	}
	_ = conn.Close()
}
