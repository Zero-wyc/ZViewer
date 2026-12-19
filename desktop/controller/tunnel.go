package controller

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
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	tunnelMaxRefreshes = 5
	// 单次探测 3s：跨境首包 + DNS 冷启动常超过 2s，2s 会把刚建好的隧道判死。
	tunnelProbeTimeout = 3 * time.Second
	// 探测起始间隔 400ms：比原来的 300ms 稍松，给边缘路由收敛留一点时间；
	// 后续按 1s → 2s → 5s 退避，避免 DNS 等待/预热期间持续高频握手的浪费。
	tunnelProbeInterval = 400 * time.Millisecond
	// 连续失败 3 次且至少观察 6s 才判死：真实故障几秒内就能确定，
	// 而刚注册的隧道常在 1-3s 内先返回 530，不该被两次快速失败带走。
	tunnelProbeFailures = 3
	tunnelProbeGrace    = 6 * time.Second
	// 单个候选的探测硬上限：530 预热不计数失败，但也不能无限等。
	tunnelProbeDeadline = 15 * time.Second
	// Cloudflare 临时域名的 DNS 下发可能延迟数分钟（2026-12 官方确认的 quick tunnel
	// 故障）：域名没解析时不计硬失败，也不换候选（刷新会拿到新域名重新排队），
	// 而是在原地址上最多等这么久。
	tunnelDNSDeadline = 2 * time.Minute
	// 首个候选要过杀软扫描、建 4 条连接、跨境握手，给 28s；后续候选复用已下载的
	// 组件与 TLS 会话，15s 足够，避免整体启动被拖到几分钟。
	tunnelReadyTimeout      = 28 * time.Second
	tunnelRetryReadyTimeout = 15 * time.Second
)

// 刷新退避：原来的 250ms 会在几十秒内连续创建多个 quick tunnel，
// 容易踩到 Cloudflare 的创建频率限制（429），越刷新越失败。
var tunnelRefreshBackoff = []time.Duration{
	time.Second,
	2 * time.Second,
	3 * time.Second,
	4 * time.Second,
	4 * time.Second,
}

var errTunnelOrigin = errors.New("本机源站不可用")
var errTunnelCannotRetry = errors.New("无法安全继续刷新")

// errTunnelEdgeWarming 表示边缘已接住请求但还没路由到连接器（HTTP 530 / 1033）。
// 这是刚拿到 URL 时的正常状态，不计入「连续失败」，只受探测总时长约束。
var errTunnelEdgeWarming = errors.New("Cloudflare 边缘尚未就绪")

// errTunnelRateLimited 表示 quick tunnel 创建太密被 Cloudflare 限流（HTTP 429）。
var errTunnelRateLimited = errors.New("Cloudflare 暂时限流")

// errTunnelDNSUnpublished 表示公网域名还没有解析记录（NXDOMAIN / 解析失败）。
// 这是 quick tunnel 刚创建后的常态，Cloudflare DNS 下发延迟时可长达数分钟；
// 不计入硬失败，也不触发自动刷新——刷新会换一个新域名重新排队。
var errTunnelDNSUnpublished = errors.New("Cloudflare 临时域名尚未解析")

// cloudflared 的退出码没有公开文档，这里以 2026.12.0 的实测为准：
//
//	0    正常结束（Ctrl+C / SIGTERM 走优雅退出，也是 0）
//	1    一般错误：429 限流、5xx、网络、证书都落在这一类，只能看最后一条输出
//	2    参数解析失败（用法错误）
//	255  令牌或必填参数非法（tunnel run --token 给错即 255）
//	-1   Linux/macOS 被信号杀死（Go 的 ExitCode 对信号终止返回 -1）
//
// Windows 上强杀与崩溃是 NTSTATUS，单独列出。
const (
	windowsExitControlC        = 3221225786 // 0xC000013A：Ctrl+C / 终端被关闭
	windowsExitAccessViolation = 3221225477 // 0xC0000005：访问违例，常见于组件损坏或杀软注入
	windowsExitStackOverflow   = 3221225725 // 0xC00000FD：栈溢出
	windowsExitFailFast        = 3221226505 // 0xC0000409：/GS 检测，多为杀软或注入
)

// cloudflaredExitError 把一次异常退出翻译成「原因 + 下一步动作」。
// 原始退出码保留给日志排查，ErrorCode 给界面做分支（例如提示重新下载组件）。
type cloudflaredExitError struct {
	Code      int
	Reason    string
	Advice    string
	ErrorCode string
	Suffix    string
}

func (e *cloudflaredExitError) Error() string {
	label := fmt.Sprintf("退出码 %d", e.Code)
	if e.Code < 0 {
		label = "被信号终止"
	}
	message := fmt.Sprintf("cloudflared 提前退出（%s）：%s", label, e.Reason)
	if e.Advice != "" {
		message += "；" + e.Advice
	}
	if e.Suffix != "" {
		message += "；" + e.Suffix
	}
	return message
}

func (e *cloudflaredExitError) withSuffix(suffix string) *cloudflaredExitError {
	clone := *e
	clone.Suffix = suffix
	return &clone
}

func windowsExitName(code int) string {
	switch code {
	case windowsExitControlC:
		return "0xC000013A"
	case windowsExitAccessViolation:
		return "0xC0000005"
	case windowsExitStackOverflow:
		return "0xC00000FD"
	case windowsExitFailFast:
		return "0xC0000409"
	}
	return ""
}

func isCloudflaredKilled(code int) bool {
	return code < 0 || code == 130 || code == 137 || code == 143 ||
		code == windowsExitControlC || code == windowsExitFailFast
}

// classifyCloudflaredExit 先按退出码归类，再用最后一条输出细分 code 1：
// 429 与 5xx 在 cloudflared 里同样是 1，只能靠文案区分。
func classifyCloudflaredExit(code int, lastOutput string) *cloudflaredExitError {
	output := strings.TrimSpace(lastOutput)
	lower := strings.ToLower(output)
	exit := &cloudflaredExitError{Code: code}

	switch {
	case code == 0:
		exit.ErrorCode = "cloudflared_exit_closed"
		exit.Reason = "连接被主动关闭，进程正常结束"
		exit.Advice = "多为本机其他程序或用户结束了 cloudflared.exe；重新启动即可，反复出现请检查安全软件"
		return exit
	case code == windowsExitAccessViolation || code == windowsExitStackOverflow:
		exit.ErrorCode = "cloudflared_exit_crashed"
		exit.Reason = "进程异常崩溃（" + windowsExitName(code) + "）"
		exit.Advice = "多为组件损坏或被安全软件注入；重新下载 cloudflared 组件后再试，仍崩溃请反馈日志"
		return exit
	case isCloudflaredKilled(code):
		exit.ErrorCode = "cloudflared_exit_killed"
		exit.Reason = "进程被系统或安全软件强制结束"
		if name := windowsExitName(code); name != "" {
			exit.Reason = "进程被 Ctrl+C 或系统强制结束（" + name + "）"
		}
		exit.Advice = "把 cloudflared.exe 加入杀毒软件与防火墙白名单后再试"
		return exit
	case code == 2 || code == 255 ||
		strings.Contains(lower, "provided tunnel token is not valid") ||
		strings.Contains(lower, "flag provided but not defined") ||
		strings.Contains(lower, "incorrect usage") ||
		strings.Contains(lower, "is no longer supported"):
		exit.ErrorCode = "cloudflared_exit_args"
		exit.Reason = "启动参数或隧道令牌不被接受"
		exit.Advice = "组件可能损坏或版本过旧；在设置里重新下载 cloudflared 组件后再试"
		return exit
	}

	switch {
	case strings.Contains(lower, "status 429"), strings.Contains(lower, "too many requests"),
		strings.Contains(lower, "rate limit"), strings.Contains(lower, "tunnelstore request failed"):
		exit.ErrorCode = "cloudflared_exit_limited"
		exit.Reason = "Quick Tunnel 创建被 Cloudflare 限流（HTTP 429）"
		exit.Advice = "等 1-2 分钟再试；若开着系统代理请确认代理可用；仍失败可换网络或改用固定命名隧道"
	case strings.Contains(lower, "provisioning failed"), strings.Contains(lower, "status 5"):
		exit.ErrorCode = "cloudflared_exit_rejected"
		exit.Reason = "Cloudflare 拒绝了隧道创建请求"
		if detail := clipText(output, 140); detail != "" {
			exit.Reason += "：" + detail
		}
		exit.Advice = "稍后重试；持续失败请检查系统时间、代理与 DNS，或改用固定命名隧道"
	case strings.Contains(lower, "failed to get tunnel"), strings.Contains(lower, "register tunnel error"),
		strings.Contains(lower, "unauthorized"):
		exit.ErrorCode = "cloudflared_exit_rejected"
		exit.Reason = "Cloudflare 拒绝注册隧道连接"
		exit.Advice = "检查系统时间是否准确、代理是否拦截；quick tunnel 可直接重新刷新地址"
	case strings.Contains(lower, "no such host"), strings.Contains(lower, "server misbehaving"),
		strings.Contains(lower, "dial tcp"), strings.Contains(lower, "i/o timeout"),
		strings.Contains(lower, "network is unreachable"), strings.Contains(lower, "connection refused"),
		strings.Contains(lower, "connect: "):
		exit.ErrorCode = "cloudflared_exit_network"
		exit.Reason = "无法连到 Cloudflare 边缘（网络或 DNS 不通）"
		exit.Advice = "检查网络与 DNS（223.5.5.5 / 1.1.1.1），关闭系统代理或 TUN 后重试"
	case strings.Contains(lower, "x509"), strings.Contains(lower, "certificate"),
		strings.Contains(lower, "tls:"), strings.Contains(lower, "handshake"):
		exit.ErrorCode = "cloudflared_exit_tls"
		exit.Reason = "TLS 握手失败（证书或系统时间异常）"
		exit.Advice = "校准系统时间；若开了代理或抓包工具，先关闭它们"
	}

	if exit.ErrorCode != "" {
		return exit
	}
	exit.ErrorCode = "cloudflared_exit_unknown"
	if output == "" {
		exit.Reason = "没有任何错误输出就退出了"
		exit.Advice = "多为被安全软件拦截或组件损坏；重新下载组件后再试"
		return exit
	}
	exit.Reason = "异常退出"
	if detail := clipText(output, 140); detail != "" {
		exit.Reason += "：" + detail
	}
	exit.Advice = "查看隧道日志；可尝试重新下载组件或切换获取源"
	return exit
}

// clipText 按字符截断，避免把一整行日志塞进界面提示。
func clipText(text string, limit int) string {
	runes := []rune(strings.TrimSpace(text))
	if len(runes) <= limit {
		return string(runes)
	}
	return string(runes[:limit]) + "…"
}

// tunnelFailureCode 提取给界面用的失败分类；没有分类就返回空串。
func tunnelFailureCode(err error) string {
	var exit *cloudflaredExitError
	if errors.As(err, &exit) {
		return exit.ErrorCode
	}
	if errors.Is(err, errCloudflaredDownloadIdle) {
		return cloudflaredDownloadIdleCode
	}
	return ""
}

type tunnelHealthPayload struct {
	Status    string `json:"status"`
	StartedAt int64  `json:"startedAt"`
}

type tunnelEvent struct {
	url        string
	registered bool
	err        string
	origin     bool
}

type tunnelCandidate struct {
	proc        *Proc
	cancel      context.CancelFunc
	events      chan tunnelEvent
	url         string
	latencyMs   int64
	metricsAddr string
	// lastOutput 取最后一条进程输出：退出码只有类别，具体原因仍要看它。
	lastOutput func() string
}

// tailOutput 在测试或旧路径没挂 lastOutput 时返回空串，不 panic。
func (c *tunnelCandidate) tailOutput() string {
	if c == nil || c.lastOutput == nil {
		return ""
	}
	return c.lastOutput()
}

func (c *Controller) tunnelReport() TunnelReport {
	c.mu.RLock()
	report := TunnelReport{State: c.tunnelState, URL: c.tunnelURL, Health: c.tunnelHealth, LatencyMs: c.tunnelLatencyMs, Message: c.tunnelMessage, ErrorCode: c.tunnelErrorCode, RefreshCount: c.tunnelRefreshCount, MaxRefreshes: tunnelMaxRefreshes, Protocol: "http2", Connections: c.tunnelConnections, Retries: c.tunnelRetries, EdgeLocation: c.tunnelEdgeLocation}
	c.mu.RUnlock()
	report.Available = c.cloudflared() != ""
	return report
}

// mainServiceState 返回主服务（网页后端）状态：running / starting / stopped。
// 源站健康检查失败时据此给出可读原因，而不是把 dial 127.0.0.1 的底层错误抛给用户。
func (c *Controller) mainServiceState() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.active == nil {
		return "stopped"
	}
	if c.backendState == "running" {
		return "running"
	}
	if c.backendState == "starting" {
		return "starting"
	}
	return "stopped"
}

// All startup work shares one context. Stop cancels downloads, probes and the
// exact child process; an old worker cannot publish into a newer session.
func (c *Controller) updateTunnel(generation uint64, state, message string, update func()) bool {
	c.mu.Lock()
	if generation != c.tunnelGeneration {
		c.mu.Unlock()
		return false
	}
	c.tunnelState, c.tunnelMessage = state, message
	c.tunnelErrorCode = ""
	if update != nil {
		update()
	}
	c.mu.Unlock()
	c.emit()
	return true
}

func (c *Controller) StartTunnel() (any, error) { return c.exclusive(c.startTunnel) }

func (c *Controller) RefreshTunnel() (any, error) {
	return c.exclusive(func() (any, error) {
		if err := c.stopTunnel(); err != nil {
			return nil, err
		}
		return c.startTunnel()
	})
}

func (c *Controller) startTunnel() (any, error) {
	c.tunnelLifecycleMu.Lock()
	defer c.tunnelLifecycleMu.Unlock()
	c.mu.Lock()
	if c.tunnelDone != nil {
		select {
		case <-c.tunnelDone:
		default:
			c.mu.Unlock()
			return c.Snapshot(), nil
		}
	}
	config := c.store.Value.Clone()
	if c.active != nil {
		config = c.active.Clone()
	}
	// 源站使用正在运行的服务配置；获取源使用用户刚保存的选择，无需重启主服务。
	config.CloudflaredSource = c.store.Value.CloudflaredSource
	if config.Port <= 0 {
		c.mu.Unlock()
		return nil, errors.New("请先确认网页服务端口")
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	c.tunnelGeneration++
	generation := c.tunnelGeneration
	c.tunnelCancel, c.tunnelDone = cancel, done
	c.tunnelRefreshCount = 0
	c.tunnelURL, c.tunnelMessage = "", "正在检查本机源站…"
	c.tunnelState, c.tunnelHealth = "health-checking", "checking"
	c.tunnelErrorCode = ""
	c.tunnelLatencyMs = 0
	c.tunnelConnections, c.tunnelRetries, c.tunnelEdgeLocation = 0, 0, ""
	c.mu.Unlock()
	c.emit()
	go c.runTunnelSession(ctx, cancel, done, generation, config)
	return c.Snapshot(), nil
}

func waitTunnel(ctx context.Context, duration time.Duration) error {
	// 先看取消再等：退避为 0 时 timer 与 ctx.Done 同时就绪，select 会随机选，
	// 可能让已取消的会话多启动一个候选。
	if err := ctx.Err(); err != nil {
		return err
	}
	if duration <= 0 {
		return nil
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// Five refreshes means at most six candidates including the initial one.
func runTunnelRefreshes(ctx context.Context, attempt func(context.Context, int) error, refresh func(int, error)) error {
	var last error
	for index := 0; index <= tunnelMaxRefreshes; index++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if index > 0 {
			refresh(index, last)
			if err := waitTunnel(ctx, tunnelRefreshDelay(index)); err != nil {
				return err
			}
		}
		last = attempt(ctx, index)
		if last == nil || tunnelShouldStopRefresh(last) {
			return last
		}
	}
	return fmt.Errorf("已自动刷新 %d 次，仍无法连通：%w", tunnelMaxRefreshes, last)
}

// tunnelShouldStopRefresh 判断换新隧道也不会好转、必须立即停下的错误：
//   - 源站不可用或旧进程无法安全退出；
//   - 临时域名还没下发 DNS：刷新会换成另一个新域名，解析等待重新开始；
//   - 已触发 Cloudflare quick tunnel 限流（429）：继续创建只会延长限流窗口。
func tunnelShouldStopRefresh(err error) bool {
	if err == nil || errors.Is(err, errTunnelOrigin) || errors.Is(err, errTunnelCannotRetry) ||
		errors.Is(err, errTunnelDNSUnpublished) || errors.Is(err, errTunnelRateLimited) {
		return true
	}
	var exit *cloudflaredExitError
	return errors.As(err, &exit) &&
		(exit.ErrorCode == "cloudflared_exit_limited" || exit.ErrorCode == "cloudflared_exit_args")
}

// tunnelRefreshDelay 返回第 index 次刷新前的等待时间（index 从 1 开始）。
func tunnelRefreshDelay(index int) time.Duration {
	if index <= 0 || len(tunnelRefreshBackoff) == 0 {
		return 0
	}
	if index > len(tunnelRefreshBackoff) {
		return tunnelRefreshBackoff[len(tunnelRefreshBackoff)-1]
	}
	return tunnelRefreshBackoff[index-1]
}

// tunnelProbeConfig 把探测参数收在一起：生产用默认值，测试传短参数，
// 既不用为了跑得快去改全局常量，也不用真的等 15 秒。
type tunnelProbeConfig struct {
	timeout     time.Duration
	interval    time.Duration
	backoffs    []time.Duration
	grace       time.Duration
	deadline    time.Duration
	dnsDeadline time.Duration
	failures    int
}

var tunnelProbeBackoff = []time.Duration{
	400 * time.Millisecond,
	time.Second,
	2 * time.Second,
	5 * time.Second,
}

var defaultTunnelProbeConfig = tunnelProbeConfig{
	timeout:     tunnelProbeTimeout,
	interval:    tunnelProbeInterval,
	backoffs:    tunnelProbeBackoff,
	grace:       tunnelProbeGrace,
	deadline:    tunnelProbeDeadline,
	dnsDeadline: tunnelDNSDeadline,
	failures:    tunnelProbeFailures,
}

// tunnelProbeWait 返回第 round 次探测（从 0 开始）后的等待时间；
// 测试用的短配置没有 backoffs 时沿用固定 interval。
func tunnelProbeWait(cfg tunnelProbeConfig, round int) time.Duration {
	if len(cfg.backoffs) == 0 {
		return cfg.interval
	}
	if round < 0 {
		round = 0
	}
	if round >= len(cfg.backoffs) {
		round = len(cfg.backoffs) - 1
	}
	return cfg.backoffs[round]
}

// Each failed request is bounded to three seconds. Three failures plus a six-second
// grace refresh the candidate; two consecutive successes publish it. 530/1033
// (edge not yet routed) only count against the probe deadline. Cancellation never retries.
func checkTunnelCandidate(ctx context.Context, probe func(context.Context) (time.Duration, error), failure func(error)) (int64, error) {
	return checkTunnelCandidateWith(ctx, probe, failure, defaultTunnelProbeConfig)
}

func checkTunnelCandidateWith(ctx context.Context, probe func(context.Context) (time.Duration, error), failure func(error), cfg tunnelProbeConfig) (int64, error) {
	started := time.Now()
	failures, successes := 0, 0
	round := 0
	var elapsed time.Duration
	var lastErr error
	var dnsSince, warmingSince time.Time
	for {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		probeCtx, cancel := context.WithTimeout(ctx, cfg.timeout)
		latency, err := probe(probeCtx)
		cancel()
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		if err == nil {
			successes++
			elapsed += latency
			if successes >= 2 {
				return elapsed.Milliseconds() / int64(successes), nil
			}
		} else {
			lastErr = err
			successes = 0
			dnsPending := errors.Is(err, errTunnelDNSUnpublished)
			warming := errors.Is(err, errTunnelEdgeWarming)
			// DNS 还没下发、530/1033 都是刚拿到 URL 时的常态：不计入硬失败。
			// 尤其域名未解析时不能按 6s 判死，也不能触发刷新换新域名。
			if !warming && !dnsPending {
				failures++
			}
			failure(err)
			spent := time.Since(started)
			if dnsPending {
				if dnsSince.IsZero() {
					dnsSince = time.Now()
				}
				limit := cfg.dnsDeadline
				if limit <= 0 {
					limit = cfg.deadline
				}
				if time.Since(dnsSince) >= limit {
					return 0, fmt.Errorf("%w（已等待 %s）：%v", errTunnelDNSUnpublished, limit, lastErr)
				}
			} else {
				if failures >= cfg.failures && spent >= cfg.grace {
					return 0, fmt.Errorf("连续 %d 次检测未通过：%w", failures, lastErr)
				}
				if warming {
					if warmingSince.IsZero() {
						warmingSince = time.Now()
					}
					if time.Since(warmingSince) >= cfg.deadline {
						return 0, fmt.Errorf("检测超时（%s 内未就绪）：%w", cfg.deadline, lastErr)
					}
				} else if spent >= cfg.deadline {
					return 0, fmt.Errorf("检测超时（%s 内未就绪）：%w", cfg.deadline, lastErr)
				}
			}
		}
		if err := waitTunnel(ctx, tunnelProbeWait(cfg, round)); err != nil {
			return 0, err
		}
		round++
	}
}

func tunnelOriginURL(config Config) string {
	scheme := "http"
	if config.Https {
		scheme = "https"
	}
	return fmt.Sprintf("%s://127.0.0.1:%d", scheme, config.Port)
}

func (c *Controller) probeTunnelOrigin(ctx context.Context, config Config) (tunnelHealthPayload, error) {
	transport := &http.Transport{DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	if config.Https {
		raw, err := os.ReadFile(c.certs.Paths().CA)
		if err != nil {
			return tunnelHealthPayload{}, fmt.Errorf("读取本机证书失败：%w", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(raw) {
			return tunnelHealthPayload{}, errors.New("本机 CA 证书无效")
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: pool, ServerName: "localhost"}
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, tunnelOriginURL(config)+"/health", nil)
	if err != nil {
		return tunnelHealthPayload{}, err
	}
	response, err := (&http.Client{Transport: transport, Timeout: 1500 * time.Millisecond}).Do(request)
	if err != nil {
		return tunnelHealthPayload{}, err
	}
	defer response.Body.Close()
	var health tunnelHealthPayload
	err = json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&health)
	if err != nil || response.StatusCode != http.StatusOK || health.Status != "ok" {
		return health, fmt.Errorf("本机 /health 返回异常（HTTP %d）", response.StatusCode)
	}
	return health, nil
}

// newTunnelProbeClient 探测公网隧道：保留 HTTP_PROXY/HTTPS_PROXY 环境变量支持，
// 与 cloudflared 使用同一出口——强制直连会把「隧道已通但只能经代理探测」的网络误判为失败。
// 未配置代理时直连，固定 IPv4 与 cloudflared 的 --edge-ip-version 4 对齐，避开 IPv6 黑洞。
func newTunnelProbeClient() *http.Client {
	dialer := &net.Dialer{Timeout: tunnelProbeTimeout, KeepAlive: -1}
	return &http.Client{
		Timeout: tunnelProbeTimeout,
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
				return dialTunnelContext(ctx, dialer, addr)
			},
			DisableKeepAlives:   true,
			TLSHandshakeTimeout: tunnelProbeTimeout,
			ForceAttemptHTTP2:   false,
		},
	}
}

func probePublicTunnel(ctx context.Context, candidate string, startedAt int64, client *http.Client) (time.Duration, error) {
	started := time.Now()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(candidate, "/")+"/health", nil)
	if err != nil {
		return 0, err
	}
	request.Header.Set("Cache-Control", "no-cache, no-store")
	request.Header.Set("User-Agent", "ZViewerDesktop-TunnelHealth")
	response, err := client.Do(request)
	if err != nil {
		// DoH 解析失败已经是分类过的错误，直接保留，避免重复包一层。
		if errors.Is(err, errTunnelDNSUnpublished) {
			return 0, err
		}
		var dns *net.DNSError
		if errors.As(err, &dns) {
			return 0, fmt.Errorf("公网域名解析失败：%w：%v", errTunnelDNSUnpublished, err)
		}
		return 0, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 4096))
	if err != nil {
		return 0, err
	}
	if response.StatusCode == http.StatusTooManyRequests {
		return 0, fmt.Errorf("%w（HTTP 429）", errTunnelRateLimited)
	}
	// Cloudflare 在连接器尚未注册时会给 530（error 1033）。这是预热，不是故障。
	if response.StatusCode == 530 {
		return 0, fmt.Errorf("%w（HTTP 530 / 1033）", errTunnelEdgeWarming)
	}
	if response.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("公网 /health 返回 HTTP %d", response.StatusCode)
	}
	var health tunnelHealthPayload
	if json.Unmarshal(body, &health) != nil || health.Status != "ok" {
		return 0, errors.New("公网响应不是 ZViewer 健康接口")
	}
	if startedAt > 0 && health.StartedAt != startedAt {
		return 0, errors.New("公网隧道未指向本次启动的 ZViewer 服务")
	}
	return time.Since(started), nil
}

func (c *Controller) prepareCloudflared(ctx context.Context, generation uint64, source string) (string, error) {
	exe := c.cloudflared()
	sources := []string{source}
	if source != cloudflaredSourceGitHub {
		sources = append(sources, cloudflaredSourceGitHub)
	}
	fallback := ""
	for _, selected := range sources {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		name := cloudflaredSourceName(selected)
		if selected == cloudflaredSourceGitCode {
			// GitCode 镜像给的是钉死版本的仓库直链：缺文件就下载；文件还在但版本落后
			// （组件库换过新版本）也要重下一次，否则装过一次的用户会永远停在旧版。
			// 不查 GitHub Release API——大陆网络正是查不通才要用镜像；
			// 也不比对摘要（仓库文件换了不必改代码），只做大小与 PE 头检查。
			if exe != "" && !cloudflaredNeedsUpdate(installedCloudflaredVersion(ctx, exe), cloudflaredSpec.Version) {
				return exe, nil
			}
			c.updateTunnel(generation, "downloading", fallback+"正在通过 "+name+" 下载 cloudflared，完成后启动…", nil)
			updated, err := c.downloadCloudflared(ctx, cloudflaredSpec.mirrorURL(), "", exe != "")
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			if err == nil {
				c.log("已通过 "+name+" 下载 cloudflared.exe", "tunnel", "INFO")
				return updated, nil
			}
			var installErr *cloudflaredInstallError
			if errors.As(err, &installErr) {
				// 旧版 cloudflared 可能正被上一次连接占用，替换不了；能跑就先跑。
				if exe != "" && fileExists(exe) {
					c.log("cloudflared 更新失败，继续使用现有组件："+err.Error(), "tunnel", "WARN")
					return exe, nil
				}
				// 本地落盘失败换源也没用，直接报给用户。
				return "", err
			}
			fallback = "GitCode 镜像不可用，已回退 GitHub 官方。"
			c.log(fallback+err.Error(), "tunnel", "WARN")
			continue
		}
		c.updateTunnel(generation, "checking", fallback+"正在通过 "+name+" 检查 cloudflared 更新…", nil)
		release, latest, releaseErr := latestCloudflaredRelease(ctx, selected)
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if releaseErr != nil {
			if selected != cloudflaredSourceGitHub {
				fallback = "前置反代不可用，已回退 GitHub 官方。"
				c.log(fallback+releaseErr.Error(), "tunnel", "WARN")
				continue
			}
			if exe != "" {
				c.log("组件更新检查失败，使用现有组件："+releaseErr.Error(), "tunnel", "WARN")
				return exe, nil
			}
		}
		if exe != "" && !cloudflaredVersionIsOlder(installedCloudflaredVersion(ctx, exe), latest) {
			return exe, ctx.Err()
		}
		downloadURL, checksum := cloudflaredDownloadURL, ""
		if releaseErr == nil {
			downloadURL = "https://github.com/cloudflare/cloudflared/releases/download/" + release.TagName + "/cloudflared-windows-amd64.exe"
			checksum = checksumForRelease(release.Body)
		}
		c.updateTunnel(generation, "downloading", fallback+"正在通过 "+name+" 下载 cloudflared，完成后启动。持续收到数据会继续下载，连续 1 分钟无响应才中断。", nil)
		updated, err := c.downloadCloudflared(ctx, cloudflaredSourceURL(selected, downloadURL), checksum, exe != "")
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if err == nil {
			c.log("已通过 "+name+" 下载 cloudflared.exe", "tunnel", "INFO")
			return updated, nil
		}
		var installErr *cloudflaredInstallError
		if errors.As(err, &installErr) {
			if exe != "" && fileExists(exe) {
				c.log("组件文件安装失败，使用现有组件："+err.Error(), "tunnel", "WARN")
				return exe, nil
			}
			return "", err
		}
		if selected != cloudflaredSourceGitHub {
			fallback = "前置反代下载失败，已回退 GitHub 官方。"
			c.log(fallback+err.Error(), "tunnel", "WARN")
			continue
		}
		if exe != "" {
			c.log("组件更新失败，使用现有组件："+err.Error(), "tunnel", "WARN")
			return exe, nil
		}
		return "", err
	}
	return "", errors.New("没有可用的 cloudflared 获取源")
}

// waitTunnelProcess 等待取消触发后的优雅退出（Unix 为 SIGTERM），
// 超时再强杀，避免每次停止都把 cloudflared 直接 TerminateProcess。
func waitTunnelProcess(proc *Proc, grace time.Duration) error {
	if proc == nil || proc.Exited() {
		return nil
	}
	select {
	case <-proc.done:
		return nil
	case <-time.After(grace):
	}
	if proc.cmd != nil && proc.cmd.Process != nil {
		_ = proc.cmd.Process.Kill()
	}
	select {
	case <-proc.done:
		return nil
	case <-time.After(2 * time.Second):
		return errors.New("旧隧道进程尚未退出，已取消后续刷新")
	}
}

func stopTunnelCandidate(candidate *tunnelCandidate) error {
	if candidate == nil {
		return nil
	}
	candidate.cancel()
	return waitTunnelProcess(candidate.proc, 2*time.Second)
}

func (c *Controller) startTunnelCandidate(ctx context.Context, generation uint64, config Config, exe string, startedAt int64, quickService string, readyBudget time.Duration) (winner *tunnelCandidate, resultErr error) {
	if readyBudget <= 0 {
		readyBudget = tunnelRetryReadyTimeout
	}
	attemptCtx, cancel := context.WithCancel(ctx)
	events := make(chan tunnelEvent, 64)
	metricsAddr, err := freeTunnelMetricsAddr()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("无法为 cloudflared 分配本地 metrics 端口：%w", err)
	}
	// --edge-ip-version 4：国内不少网络的 IPv6 是黑洞，cloudflared 默认 auto 可能先试 v6
	// 再回落，注册窗口被白白吃掉；探测侧也固定 tcp4，保证两边走同一条路。
	// --metrics：只绑定 127.0.0.1 的临时端口，用于 /ready 与 /metrics 观测。
	args := []string{"tunnel", "--url", tunnelOriginURL(config), "--no-autoupdate", "--protocol", "http2", "--edge-ip-version", "4", "--proxy-connect-timeout", "3s", "--proxy-tls-timeout", "3s", "--metrics", metricsAddr}
	// --quick-service：建票请求改发到壳起的本机中继（直连被 Cloudflare 限流时自动转系统代理）。
	if quickService != "" {
		args = append(args, "--quick-service", quickService)
	}
	if config.Https {
		args = append(args, "--no-tls-verify", "--origin-server-name", "localhost")
	}
	// cloudflared 的 stdout/stderr 由两个 goroutine 并发回调，最后一行要加锁记。
	var outputMu sync.Mutex
	lastOutput := ""
	snapshotOutput := func() string {
		outputMu.Lock()
		defer outputMu.Unlock()
		return lastOutput
	}
	proc, err := startProcessContext(attemptCtx, "", exe, args, nil, filepath.Dir(exe), func(line string) {
		if attemptCtx.Err() != nil {
			return
		}
		outputMu.Lock()
		lastOutput = c.sanitize(line)
		outputMu.Unlock()
		c.log(tunnelPattern.ReplaceAllString(line, "[等待健康检查]"), "tunnel", classifyLevel(line))
		event := tunnelEvent{url: tunnelPattern.FindString(line), registered: strings.Contains(line, "Registered tunnel connection")}
		if strings.Contains(line, " ERR ") || strings.Contains(line, "Unable to reach the origin") {
			event.err = c.sanitize(tunnelPattern.ReplaceAllString(line, "[候选地址]"))
			lower := strings.ToLower(line)
			event.origin = strings.Contains(lower, "originservice=") || strings.Contains(lower, "unable to reach the origin") || strings.Contains(lower, "connection refused")
		}
		if event.url != "" || event.registered || event.err != "" {
			select {
			case events <- event:
			default:
			}
		}
	})
	if err != nil {
		cancel()
		return nil, err
	}
	candidate := &tunnelCandidate{proc: proc, cancel: cancel, events: events, lastOutput: snapshotOutput, metricsAddr: metricsAddr}
	defer func() {
		if resultErr != nil {
			if err := stopTunnelCandidate(candidate); err != nil {
				resultErr = fmt.Errorf("%w: %v", errTunnelCannotRetry, err)
			}
			c.mu.Lock()
			if c.tunnel == proc {
				c.tunnel = nil
			}
			c.mu.Unlock()
		}
	}()
	c.mu.Lock()
	if generation != c.tunnelGeneration || ctx.Err() != nil {
		c.mu.Unlock()
		return nil, context.Canceled
	}
	c.tunnel = proc
	c.mu.Unlock()
	lastError := "Cloudflare 尚未输出公网地址"
	timer := time.NewTimer(readyBudget)
	defer timer.Stop()
	// 只等 URL，不等 "Registered tunnel connection"：URL 一出来边缘通常已经能服务，
	// 注册日志可能晚 1-2 秒，或因日志级别/版本改文案根本不出现。等它等于把
	// 本来可用的隧道拖到超时——这也是「有概率启动失败」的一个直接来源。
	for candidate.url == "" {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-proc.done:
			output := snapshotOutput()
			if strings.TrimSpace(output) == "" {
				output = lastError
			}
			return nil, classifyCloudflaredExit(proc.Wait(), output)
		case <-timer.C:
			return nil, fmt.Errorf("连接建立超时（%s）：%s", readyBudget, lastError)
		case event := <-events:
			if event.url != "" {
				candidate.url = event.url
			}
			if event.err != "" {
				lastError = event.err
			}
		}
	}
	c.updateTunnel(generation, "health-checking", "已拿到公网地址，正在检测公网访问…", nil)
	probeClient := newTunnelProbeClient()
	defer probeClient.CloseIdleConnections()
	warmingLogged, dnsWaiting := false, false
	candidate.latencyMs, err = checkTunnelCandidate(ctx, func(probeCtx context.Context) (time.Duration, error) {
		if proc.Exited() {
			return 0, classifyCloudflaredExit(proc.Wait(), snapshotOutput())
		}
		return probePublicTunnel(probeCtx, candidate.url, startedAt, probeClient)
	}, func(err error) {
		if errors.Is(err, errTunnelDNSUnpublished) {
			// DNS 延迟期间每 400ms 一条会刷屏，只提示并记录第一次；同一个域名继续等，
			// 不刷新换候选（换新域名只会重新排队）。
			if !dnsWaiting {
				dnsWaiting = true
				c.updateTunnel(generation, "health-checking", "Cloudflare 临时域名尚未解析，正在等待 DNS 下发（最长 2 分钟，可手动中断）…", nil)
				c.log("Cloudflare 临时域名尚未解析，继续等待同一候选："+err.Error(), "tunnel", "INFO")
			}
			return
		}
		if errors.Is(err, errTunnelEdgeWarming) {
			// 预热期间每 400ms 一条会刷屏，只记第一次。
			if !warmingLogged {
				warmingLogged = true
				dnsWaiting = false
				c.updateTunnel(generation, "health-checking", "Cloudflare 边缘还在路由该地址，继续等待…", nil)
				c.log("Cloudflare 边缘还在路由该地址，继续等待："+err.Error(), "tunnel", "INFO")
			}
			return
		}
		c.log("候选隧道检测失败："+err.Error(), "tunnel", "WARN")
	})
	if err != nil {
		return nil, err
	}
	// Earlier connector warnings are superseded by the successful public probes.
	for {
		select {
		case <-events:
		default:
			return candidate, nil
		}
	}
}

// tunnelProbeAdvice 把最终失败翻译成可执行建议：这类问题只看日志很难判断，
// 直接把「换网络 / 换 DNS / 等限流」写进错误消息，比一句「检测未通过」有用。
func tunnelProbeAdvice(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, errTunnelDNSUnpublished):
		return "。Cloudflare 的临时域名 DNS 尚未下发（官方近期存在分钟级延迟），通常需等几分钟；请稍后重新启动，或改用固定命名隧道。"
	case errors.Is(err, errTunnelEdgeWarming):
		return "。Cloudflare 边缘持续返回 530/1033，通常是本机到边缘的线路或 DNS 问题：换手机热点、关闭系统代理后重试；仍不行可改用固定命名隧道。"
	case errors.Is(err, errTunnelRateLimited):
		return "。Quick Tunnel 创建被 Cloudflare 限流（直连与系统代理均未通过），稍后重试或改用固定命名隧道。"
	case strings.Contains(err.Error(), "域名解析失败"):
		return "。公网域名解析失败，可能是 DNS 污染：换 DNS（223.5.5.5 / 1.1.1.1）或关闭代理后重试。"
	}
	return ""
}

func (c *Controller) runTunnelSession(ctx context.Context, cancel context.CancelFunc, done chan struct{}, generation uint64, config Config) {
	var candidate *tunnelCandidate
	defer func() {
		cancel()
		_ = stopTunnelCandidate(candidate)
		c.mu.Lock()
		if generation == c.tunnelGeneration {
			c.tunnel = nil
			c.tunnelCancel = nil
			if c.tunnelState != "error" {
				c.tunnelState, c.tunnelHealth = "stopped", "stopped"
				c.tunnelURL = ""
				c.tunnelMessage = "已停止隧道和自动刷新"
			}
			c.tunnelConnections, c.tunnelRetries, c.tunnelEdgeLocation = 0, 0, ""
		}
		close(done)
		c.mu.Unlock()
		c.emit()
	}()
	fail := func(err error) {
		if ctx.Err() == nil {
			code := tunnelFailureCode(err)
			c.updateTunnel(generation, "error", err.Error()+tunnelProbeAdvice(err), func() {
				c.tunnelURL, c.tunnelHealth = "", "unhealthy"
				c.tunnelErrorCode = code
				c.tunnelConnections, c.tunnelRetries, c.tunnelEdgeLocation = 0, 0, ""
			})
			c.log(err.Error(), "tunnel", "ERROR")
		}
	}
	var origin tunnelHealthPayload
	var err error
	for index := 0; index < 2; index++ {
		origin, err = c.probeTunnelOrigin(ctx, config)
		if err == nil {
			break
		}
		if ctx.Err() != nil {
			return
		}
		if index == 0 {
			_ = waitTunnel(ctx, 250*time.Millisecond)
		}
	}
	if err != nil {
		switch c.mainServiceState() {
		case "starting":
			fail(errors.New("ZViewer 主进程正在启动，请稍后再一键启动隧道"))
		case "stopped":
			fail(errors.New("ZViewer 主进程未启动，请先启动主服务再开隧道"))
		default:
			fail(fmt.Errorf("本机源站 %s 未通过健康检查：%w", tunnelOriginURL(config), err))
		}
		return
	}
	exe, err := c.prepareCloudflared(ctx, generation, config.CloudflaredSource)
	if err != nil {
		fail(err)
		return
	}
	// 建票中继：cloudflared 自身建票不走系统代理，国内出口 IP 被 Cloudflare 限流时
	// 由壳代它直连/经代理换票（见 tunnel_provision.go）。起不来就退回原生直连。
	quickService := ""
	if relay, relayErr := startTunnelProvisionRelay(c); relayErr != nil {
		c.log("无法启动本机建票中继，改用 cloudflared 直连建票："+relayErr.Error(), "tunnel", "WARN")
	} else {
		quickService = relay.URL()
		defer relay.Close()
	}
	err = runTunnelRefreshes(ctx, func(ctx context.Context, index int) error {
		c.updateTunnel(generation, "connecting", fmt.Sprintf("正在建立 HTTP/2 隧道（自动刷新 %d/%d）…", index, tunnelMaxRefreshes), func() {
			c.tunnelRefreshCount = index
			c.tunnelURL = ""
			c.tunnelHealth = "checking"
			c.tunnelLatencyMs = 0
			c.tunnelConnections, c.tunnelRetries, c.tunnelEdgeLocation = 0, 0, ""
		})
		if _, err := c.probeTunnelOrigin(ctx, config); err != nil {
			if c.mainServiceState() != "running" {
				return fmt.Errorf("%w：ZViewer 主进程未在运行", errTunnelOrigin)
			}
			return fmt.Errorf("%w：%v", errTunnelOrigin, err)
		}
		var attemptErr error
		budget := tunnelRetryReadyTimeout
		if index == 0 {
			budget = tunnelReadyTimeout
		}
		candidate, attemptErr = c.startTunnelCandidate(ctx, generation, config, exe, origin.StartedAt, quickService, budget)
		return attemptErr
	}, func(index int, err error) {
		c.updateTunnel(generation, "refreshing", fmt.Sprintf("检测未通过，正在自动刷新 %d/%d，可随时中断", index, tunnelMaxRefreshes), func() { c.tunnelRefreshCount = index })
		c.log(fmt.Sprintf("自动刷新隧道 %d/%d：%v", index, tunnelMaxRefreshes, err), "tunnel", "WARN")
	})
	if err != nil {
		fail(err)
		return
	}
	if ctx.Err() != nil {
		return
	}
	c.updateTunnel(generation, "running", "启动健康检查通过；此后保持当前地址，连接中断时仅在原地址重连。", func() {
		c.tunnelURL = candidate.url
		c.tunnelHealth = "healthy"
		c.tunnelLatencyMs = candidate.latencyMs
	})
	c.log(fmt.Sprintf("HTTP/2 隧道健康检查通过：%s，平均耗时 %d ms，自动刷新 %d 次", candidate.url, candidate.latencyMs, c.tunnelReport().RefreshCount), "tunnel", "INFO")
	go c.watchTunnelRuntime(ctx, generation, candidate, origin.StartedAt)
	originFailed := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-candidate.proc.done:
			exit := classifyCloudflaredExit(candidate.proc.Wait(), candidate.tailOutput())
			fail(exit.withSuffix("当前地址已失效，未自动更换地址"))
			return
		case event := <-candidate.events:
			originFailed = c.observeTunnelEvent(generation, event, originFailed)
		}
	}
}

func (c *Controller) observeTunnelEvent(generation uint64, event tunnelEvent, originFailed bool) bool {
	if event.err != "" {
		originFailed = originFailed || event.origin
		message := "Cloudflare 链路中断，组件正在原地址重连；可手动刷新。"
		if event.origin {
			message = "Cloudflare 无法访问本机源站：" + event.err
		}
		c.updateTunnel(generation, "reconnecting", message, func() { c.tunnelHealth = "degraded" })
	} else if event.registered && !originFailed {
		c.updateTunnel(generation, "running", "Cloudflare 连接已恢复，继续使用原地址。", func() { c.tunnelHealth = "healthy" })
	}
	return originFailed
}

func (c *Controller) stopTunnel() error {
	c.tunnelLifecycleMu.Lock()
	defer c.tunnelLifecycleMu.Unlock()
	c.mu.Lock()
	cancel, done, proc := c.tunnelCancel, c.tunnelDone, c.tunnel
	c.tunnelErrorCode = ""
	if cancel == nil {
		c.tunnelState, c.tunnelHealth = "stopped", "stopped"
		c.tunnelURL, c.tunnelMessage = "", ""
		c.mu.Unlock()
		return nil
	}
	c.tunnelState, c.tunnelMessage = "stopping", "正在中断检测、自动刷新和隧道进程…"
	c.mu.Unlock()
	c.emit()
	cancel()
	if err := waitTunnelProcess(proc, 3*time.Second); err != nil {
		// 候选可能还没写回 c.tunnel（探测/下载阶段），继续等会话收尾。
		select {
		case <-done:
			return nil
		case <-time.After(2 * time.Second):
			return errors.New("已取消自动刷新，正在等待隧道进程退出")
		}
	}
	select {
	case <-done:
		return nil
	case <-time.After(3 * time.Second):
		return errors.New("已取消自动刷新，正在等待隧道进程退出")
	}
}

func (c *Controller) stopTunnelForOriginFailure() {
	c.mu.RLock()
	active := c.tunnelCancel != nil
	generation := c.tunnelGeneration
	c.mu.RUnlock()
	if !active {
		return
	}
	err := c.stopTunnel()
	message := "本机 ZViewer 主服务意外退出，隧道已停止；请先重新启动主服务。"
	if err != nil {
		message += " " + err.Error()
	}
	c.updateTunnel(generation, "error", message, func() { c.tunnelHealth = "unhealthy"; c.tunnelURL = "" })
}

func (c *Controller) StopTunnel() error          { err := c.stopTunnel(); c.emit(); return err }
func (c *Controller) TunnelReport() TunnelReport { return c.tunnelReport() }
