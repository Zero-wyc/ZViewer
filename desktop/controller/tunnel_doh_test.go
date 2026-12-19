package controller

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func resetTunnelDNSCache() {
	tunnelDNSCache.Lock()
	tunnelDNSCache.m = map[string]tunnelDNSCacheEntry{}
	tunnelDNSCache.Unlock()
}

func TestResolveTunnelIPv4UsesDoHAndCaches(t *testing.T) {
	resetTunnelDNSCache()
	previousEndpoints, previousTTL, previousTimeout := tunnelDoHEndpoints, tunnelDNSPositiveTTL, tunnelDoHTimeout
	defer func() {
		tunnelDoHEndpoints, tunnelDNSPositiveTTL, tunnelDoHTimeout = previousEndpoints, previousTTL, previousTimeout
		resetTunnelDNSCache()
	}()
	tunnelDNSPositiveTTL = time.Minute
	tunnelDoHTimeout = time.Second
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Query().Get("name") != "demo.trycloudflare.com" || r.URL.Query().Get("type") != "A" {
			t.Errorf("unexpected DoH query: %s", r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "application/dns-json")
		_, _ = w.Write([]byte(`{"Status":0,"Answer":[{"name":"demo.trycloudflare.com","type":1,"data":"203.0.113.42"}]}`))
	}))
	defer server.Close()
	tunnelDoHEndpoints = []string{server.URL}

	ips, err := resolveTunnelIPv4(context.Background(), "demo.trycloudflare.com")
	if err != nil {
		t.Fatal(err)
	}
	if len(ips) != 1 || ips[0].String() != "203.0.113.42" {
		t.Fatalf("unexpected DoH resolution: %v", ips)
	}
	if _, err := resolveTunnelIPv4(context.Background(), "demo.trycloudflare.com"); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatalf("positive DoH result was not cached: calls=%d", calls.Load())
	}
}

func TestResolveTunnelIPv4ReportsMissingAnswer(t *testing.T) {
	resetTunnelDNSCache()
	previousEndpoints := tunnelDoHEndpoints
	defer func() { tunnelDoHEndpoints = previousEndpoints; resetTunnelDNSCache() }()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/dns-json")
		_, _ = w.Write([]byte(`{"Status":0,"Answer":[]}`))
	}))
	defer server.Close()
	tunnelDoHEndpoints = []string{server.URL}

	_, err := resolveTunnelIPv4(context.Background(), "pending.trycloudflare.com")
	if err == nil || !strings.Contains(err.Error(), "尚未下发") {
		t.Fatalf("empty answer should report unpublished DNS: %v", err)
	}
}

func TestResolveTunnelIPv4FallsBackToNextEndpoint(t *testing.T) {
	resetTunnelDNSCache()
	previousEndpoints := tunnelDoHEndpoints
	defer func() { tunnelDoHEndpoints = previousEndpoints; resetTunnelDNSCache() }()
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "down", http.StatusBadGateway)
	}))
	defer bad.Close()
	good := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/dns-json")
		_, _ = w.Write([]byte(`{"Status":0,"Answer":[{"type":1,"data":"198.51.100.7"}]}`))
	}))
	defer good.Close()
	tunnelDoHEndpoints = []string{bad.URL, good.URL}

	ips, err := resolveTunnelIPv4(context.Background(), "fallback.trycloudflare.com")
	if err != nil {
		t.Fatal(err)
	}
	if len(ips) != 1 || ips[0].String() != "198.51.100.7" {
		t.Fatalf("fallback endpoint not used: %v", ips)
	}
}
