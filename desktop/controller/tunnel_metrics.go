package controller

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// cloudflared 本地观测端口：解析 /ready 的已注册连接数与 /metrics 的核心指标，
// 既用于界面展示，也比英文日志解析稳定（日志文案随版本变化）。
var (
	tunnelMetricsInterval  = 10 * time.Second
	tunnelWatchdogInterval = 30 * time.Second
	tunnelMetricsTimeout   = 1500 * time.Millisecond
)

// 本地回环请求不能走 HTTP_PROXY，否则代理环境会把 127.0.0.1 也转出去。
var tunnelMetricsClient = &http.Client{
	Timeout: tunnelMetricsTimeout,
	Transport: &http.Transport{
		Proxy:               nil,
		DisableKeepAlives:   true,
		TLSHandshakeTimeout: tunnelMetricsTimeout,
	},
}

type tunnelMetricsSnapshot struct {
	ReadyConnections int
	HasReady         bool
	HAConnections    int
	Retries          int
	RequestErrors    int
	EdgeLocation     string
}

func (s tunnelMetricsSnapshot) connections() int {
	if s.HasReady {
		return s.ReadyConnections
	}
	return s.HAConnections
}

// freeTunnelMetricsAddr 给当前候选分配一个只监听 127.0.0.1 的临时端口。
// 选端口与 cloudflared 绑定之间有极短竞争窗口，失败时 cloudflared 会直接报错并
// 走自动刷新/重试；比默认 20241-20245 固定区间在多实例或端口被占时可靠。
func freeTunnelMetricsAddr() (string, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	addr := listener.Addr().String()
	_ = listener.Close()
	return addr, nil
}

// parseTunnelReady 读取 /ready 响应。2026.12.0 返回 JSON
// {"status":200,"readyConnections":4,"connectorId":"..."}，Content-Type 可能是 text/plain；
// 另外兼容直接以数字/布尔返回的旧形态，解析不了时返回 ok=false 交给 metrics 兜底。
func parseTunnelReady(body []byte) (readyConnections int, ok bool) {
	var payload struct {
		ReadyConnections *int `json:"readyConnections"`
		Status           any  `json:"status"`
	}
	if err := json.Unmarshal(body, &payload); err == nil && payload.ReadyConnections != nil {
		return *payload.ReadyConnections, true
	}
	text := strings.TrimSpace(string(body))
	if count, err := strconv.Atoi(text); err == nil && count >= 0 {
		return count, true
	}
	return 0, false
}

func prometheusLabels(text string) map[string]string {
	labels := map[string]string{}
	for {
		start := strings.IndexByte(text, '"')
		if start < 0 {
			return labels
		}
		eq := strings.IndexByte(text[:start], '=')
		if eq < 0 {
			return labels
		}
		key := strings.TrimSpace(strings.Trim(text[:eq], ","))
		rest := text[start+1:]
		end := strings.IndexByte(rest, '"')
		if end < 0 {
			return labels
		}
		if key != "" {
			labels[key] = strings.ReplaceAll(rest[:end], `\"`, `"`)
		}
		text = rest[end+1:]
	}
}

// parseTunnelMetrics 解析 Prometheus 文本：只需要连接数、重试、代理错误与边缘 colo。
func parseTunnelMetrics(text string) tunnelMetricsSnapshot {
	var snapshot tunnelMetricsSnapshot
	scanner := bufio.NewScanner(strings.NewReader(text))
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		value, err := strconv.ParseFloat(fields[len(fields)-1], 64)
		if err != nil {
			continue
		}
		namePart := fields[0]
		name := namePart
		labels := ""
		if index := strings.IndexByte(namePart, '{'); index >= 0 {
			name = namePart[:index]
			if end := strings.LastIndexByte(namePart, '}'); end > index {
				labels = namePart[index+1 : end]
			}
		}
		switch name {
		case "cloudflared_tunnel_ha_connections":
			snapshot.HAConnections += int(value)
		case "cloudflared_tunnel_timer_retries":
			snapshot.Retries += int(value)
		case "cloudflared_tunnel_request_errors":
			snapshot.RequestErrors += int(value)
		case "cloudflared_tunnel_server_locations":
			if value > 0 {
				parsed := prometheusLabels(labels)
				if location := parsed["edge_location"]; location != "" && snapshot.EdgeLocation == "" {
					snapshot.EdgeLocation = location
				}
			}
		}
	}
	return snapshot
}

func tunnelMetricsRequest(ctx context.Context, url string) ([]byte, int, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, 0, err
	}
	response, err := tunnelMetricsClient.Do(request)
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 2<<20))
	if err != nil {
		return nil, response.StatusCode, err
	}
	return body, response.StatusCode, nil
}

func fetchTunnelMetrics(ctx context.Context, addr string) (tunnelMetricsSnapshot, error) {
	if strings.TrimSpace(addr) == "" {
		return tunnelMetricsSnapshot{}, errors.New("metrics 端口为空")
	}
	base := "http://" + addr
	var snapshot tunnelMetricsSnapshot
	var firstErr error
	readyBody, status, err := tunnelMetricsRequest(ctx, base+"/ready")
	if err != nil {
		firstErr = err
	} else {
		// 未就绪时 cloudflared 也可能返回 JSON（readyConnections=0），照常解析。
		if count, ok := parseTunnelReady(readyBody); ok {
			snapshot.ReadyConnections, snapshot.HasReady = count, true
		} else if status != http.StatusOK {
			firstErr = fmt.Errorf("/ready 返回 HTTP %d", status)
		}
	}
	metricsBody, _, err := tunnelMetricsRequest(ctx, base+"/metrics")
	if err != nil {
		if firstErr != nil {
			return snapshot, firstErr
		}
		return snapshot, err
	}
	parsed := parseTunnelMetrics(string(metricsBody))
	parsed.ReadyConnections, parsed.HasReady = snapshot.ReadyConnections, snapshot.HasReady
	if firstErr != nil && parsed.HAConnections == 0 {
		return parsed, firstErr
	}
	return parsed, nil
}

func (c *Controller) updateTunnelMetrics(generation uint64, snapshot tunnelMetricsSnapshot) {
	connections := snapshot.connections()
	c.mu.Lock()
	if generation != c.tunnelGeneration {
		c.mu.Unlock()
		return
	}
	changed := c.tunnelConnections != connections ||
		c.tunnelRetries != snapshot.Retries ||
		c.tunnelEdgeLocation != snapshot.EdgeLocation
	if changed {
		c.tunnelConnections = connections
		c.tunnelRetries = snapshot.Retries
		c.tunnelEdgeLocation = snapshot.EdgeLocation
	}
	c.mu.Unlock()
	if changed {
		c.emit()
	}
}

func (c *Controller) updateTunnelWatchdog(generation uint64, latency time.Duration, err error) {
	c.mu.Lock()
	if generation != c.tunnelGeneration || (c.tunnelState != "running" && c.tunnelState != "reconnecting") {
		c.mu.Unlock()
		return
	}
	previousHealth := c.tunnelHealth
	if err != nil {
		// 不自动换地址：用户可手动刷新，否则会换新域名并可能触发 429。
		c.tunnelHealth = "degraded"
		c.tunnelMessage = "运行中公网健康检查失败：" + clipText(err.Error(), 140) + "；当前地址保留不自动更换，可手动刷新换新地址。"
	} else {
		if c.tunnelHealth == "degraded" {
			c.tunnelHealth = "healthy"
			c.tunnelMessage = "运行中公网健康检查已恢复，继续使用当前地址。"
		}
		c.tunnelLatencyMs = latency.Milliseconds()
	}
	c.mu.Unlock()
	if err != nil {
		if previousHealth != "degraded" {
			c.log("运行中公网看门狗检测失败："+err.Error(), "tunnel", "WARN")
		}
	} else if previousHealth == "degraded" {
		c.log("运行中公网看门狗检测恢复", "tunnel", "INFO")
	}
	c.emit()
}

// watchTunnelRuntime 在隧道运行期低频轮询 metrics 与公网 /health。
// 公网探测仅标记 degraded/恢复，不触发自动刷新或更换地址。
func (c *Controller) watchTunnelRuntime(ctx context.Context, generation uint64, candidate *tunnelCandidate, startedAt int64) {
	if candidate == nil {
		return
	}
	metricsTicker := time.NewTicker(tunnelMetricsInterval)
	defer metricsTicker.Stop()
	watchdogTicker := time.NewTicker(tunnelWatchdogInterval)
	defer watchdogTicker.Stop()
	refreshMetrics := func() {
		probeCtx, cancel := context.WithTimeout(ctx, tunnelMetricsTimeout)
		defer cancel()
		if snapshot, err := fetchTunnelMetrics(probeCtx, candidate.metricsAddr); err == nil {
			c.updateTunnelMetrics(generation, snapshot)
		}
	}
	refreshMetrics()
	for {
		select {
		case <-ctx.Done():
			return
		case <-candidate.proc.done:
			return
		case <-metricsTicker.C:
			refreshMetrics()
		case <-watchdogTicker.C:
			probeClient := newTunnelProbeClient()
			probeCtx, cancel := context.WithTimeout(ctx, tunnelProbeTimeout+2*time.Second)
			latency, err := probePublicTunnel(probeCtx, candidate.url, startedAt, probeClient)
			cancel()
			probeClient.CloseIdleConnections()
			if ctx.Err() != nil {
				return
			}
			c.updateTunnelWatchdog(generation, latency, err)
		}
	}
}
