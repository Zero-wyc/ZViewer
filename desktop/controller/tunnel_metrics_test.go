package controller

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestParseTunnelMetrics(t *testing.T) {
	text := `# HELP cloudflared_tunnel_ha_connections Number of active HA connections.
# TYPE cloudflared_tunnel_ha_connections gauge
cloudflared_tunnel_ha_connections 2
cloudflared_tunnel_timer_retries 3
cloudflared_tunnel_request_errors 1
cloudflared_tunnel_server_locations{connection_id="abc",edge_location="sin01"} 1
cloudflared_tunnel_server_locations{connection_id="def",edge_location="hkg01"} 0
cloudflared_tunnel_concurrent_requests_per_tunnel 5
`
	snapshot := parseTunnelMetrics(text)
	if snapshot.HAConnections != 2 || snapshot.Retries != 3 || snapshot.RequestErrors != 1 || snapshot.EdgeLocation != "sin01" {
		t.Fatalf("unexpected metrics: %+v", snapshot)
	}
}

func TestParseTunnelReady(t *testing.T) {
	if count, ok := parseTunnelReady([]byte(`{"status":200,"readyConnections":4,"connectorId":"id"}`)); !ok || count != 4 {
		t.Fatalf("readyConnections parse failed: count=%d ok=%v", count, ok)
	}
	if count, ok := parseTunnelReady([]byte("3\n")); !ok || count != 3 {
		t.Fatalf("plain number ready parse failed: count=%d ok=%v", count, ok)
	}
	if _, ok := parseTunnelReady([]byte("not-json")); ok {
		t.Fatal("garbage should not parse as ready")
	}
}

func TestFetchTunnelMetricsEndpoints(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ready":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(`{"status":200,"readyConnections":4}`))
		case "/metrics":
			_, _ = w.Write([]byte("cloudflared_tunnel_ha_connections 4\ncloudflared_tunnel_timer_retries 1\ncloudflared_tunnel_server_locations{edge_location=\"hkg01\"} 1\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	addr := strings.TrimPrefix(server.URL, "http://")
	snapshot, err := fetchTunnelMetrics(context.Background(), addr)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.connections() != 4 || snapshot.Retries != 1 || snapshot.EdgeLocation != "hkg01" {
		t.Fatalf("unexpected fetched metrics: %+v", snapshot)
	}
}

func TestTunnelReportMetricsAndWatchdog(t *testing.T) {
	c := &Controller{
		tunnelGeneration: 1,
		tunnelState:      "running",
		tunnelHealth:     "healthy",
		tunnelURL:        "https://demo.trycloudflare.com",
		tunnelMessage:    "启动健康检查通过",
	}
	c.updateTunnelMetrics(1, tunnelMetricsSnapshot{ReadyConnections: 4, HasReady: true, Retries: 2, EdgeLocation: "sin01"})
	report := c.tunnelReport()
	if report.Connections != 4 || report.Retries != 2 || report.EdgeLocation != "sin01" {
		t.Fatalf("metrics fields missing in report: %+v", report)
	}

	c.updateTunnelWatchdog(1, 0, errors.New("HTTP 530"))
	report = c.tunnelReport()
	if report.State != "running" || report.Health != "degraded" || report.URL != "https://demo.trycloudflare.com" {
		t.Fatalf("watchdog failure should degrade without changing address/state: %+v", report)
	}
	if !strings.Contains(report.Message, "不自动更换") {
		t.Fatalf("watchdog message missing manual refresh hint: %q", report.Message)
	}

	c.updateTunnelWatchdog(1, 25*time.Millisecond, nil)
	report = c.tunnelReport()
	if report.Health != "healthy" || report.LatencyMs != 25 {
		t.Fatalf("watchdog success did not restore health: %+v", report)
	}

	// 旧 generation 的异步回调不能污染当前状态
	c.updateTunnelMetrics(99, tunnelMetricsSnapshot{ReadyConnections: 9, HasReady: true})
	c.updateTunnelWatchdog(99, 1*time.Millisecond, errors.New("stale"))
	report = c.tunnelReport()
	if report.Connections != 4 || report.Health != "healthy" {
		t.Fatalf("stale generation modified report: %+v", report)
	}
}
