package controller

// 小白启动：一键把「主服务 + Cloudflare 临时隧道 + EasyTier 虚拟组网」全部拉起来。
//
// 面向不想理解任何概念的用户：不需要先下载组件、不需要填网络名/密钥/中继，
// 点一下即可。编排放在后台 goroutine 里执行，命令本身立即返回，界面靠快照里的
// QuickStart / Tunnel / Mesh / Components 展示进度；停止时一次全部停掉。

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"time"
)

// QuickStartReport 是小白启动编排层的状态；隧道与组网细节仍看各自的快照字段。
type QuickStartReport struct {
	Active   bool   `json:"active"`
	Stopping bool   `json:"stopping"`
	Step     string `json:"step"`
	Message  string `json:"message"`
	Error    string `json:"error,omitempty"`
}

func (c *Controller) quickReport() QuickStartReport {
	c.quickMu.Lock()
	defer c.quickMu.Unlock()
	return QuickStartReport{
		Active:   c.quickActive,
		Stopping: c.quickStopping,
		Step:     c.quickStep,
		Message:  c.quickMessage,
		Error:    c.quickError,
	}
}

// QuickStart 启动一键编排；重复点击时返回当前快照，不会叠加第二条流程。
func (c *Controller) QuickStart() (any, error) {
	c.quickMu.Lock()
	if c.quickActive || c.quickStopping {
		c.quickMu.Unlock()
		return c.Snapshot(), nil
	}
	c.quickGen++
	generation := c.quickGen
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	c.quickActive = true
	c.quickStopping = false
	c.quickStep = "service"
	c.quickMessage = "正在准备主服务…"
	c.quickError = ""
	c.quickCancel = cancel
	c.quickDone = done
	c.quickMu.Unlock()
	c.emit()

	go func() {
		defer func() {
			cancel()
			c.quickMu.Lock()
			if c.quickGen == generation {
				c.quickActive = false
				c.quickCancel = nil
				c.quickStep = ""
				c.quickMessage = ""
				if c.quickDone == done {
					c.quickDone = nil
				}
			}
			c.quickMu.Unlock()
			close(done)
			c.emit()
		}()
		c.runQuickStart(ctx, generation)
	}()
	return c.Snapshot(), nil
}

// StopQuickStart 一次停掉主服务、Cloudflare 隧道与 EasyTier 组网。
func (c *Controller) StopQuickStart() (any, error) {
	c.quickMu.Lock()
	c.quickGen++
	c.quickCancelFn()
	done := c.quickDone
	step := c.quickStep
	c.quickActive = false
	c.quickStopping = true
	c.quickStep = "stopping"
	c.quickMessage = "正在停止全部服务…"
	c.quickError = ""
	c.quickMu.Unlock()
	c.emit()
	// 正在启动主服务时由下面的 exclusiveWait 串行等待；其余阶段编排会很快响应取消。
	if done != nil && step != "service" {
		select {
		case <-done:
		case <-time.After(20 * time.Second):
		}
	}

	var errs []error
	if _, err := c.StopMesh(); err != nil {
		errs = append(errs, err)
	}
	result, err := c.exclusiveWait(60*time.Second, func() (any, error) {
		if ext := c.externalAlive(); ext != nil {
			return c.stopExternal(ext)
		}
		if err := c.stopBackend(); err != nil {
			return nil, err
		}
		return c.Snapshot(), nil
	})
	if err != nil {
		errs = append(errs, err)
	}

	c.quickMu.Lock()
	c.quickStopping = false
	c.quickStep = ""
	c.quickMessage = ""
	c.quickMu.Unlock()
	c.emit()
	if len(errs) > 0 {
		return result, errors.Join(errs...)
	}
	if result == nil {
		return c.Snapshot(), nil
	}
	return result, nil
}

// quickCancelFn 取出并清空取消函数（调用方需持有 quickMu）。
func (c *Controller) quickCancelFn() context.CancelFunc {
	cancel := c.quickCancel
	c.quickCancel = nil
	if cancel != nil {
		cancel()
	}
	return cancel
}

func (c *Controller) runQuickStart(ctx context.Context, generation uint64) {
	if !c.quickIsCurrent(generation, ctx) {
		return
	}
	if err := c.ensureQuickService(ctx, generation); err != nil {
		c.quickFail(generation, err)
		return
	}
	if err := c.ensureQuickComponents(ctx, generation); err != nil {
		c.quickFail(generation, err)
		return
	}
	meshErr := c.startQuickMesh(ctx, generation)
	if !c.quickIsCurrent(generation, ctx) {
		return
	}
	tunnelErr := c.startQuickTunnel(ctx, generation)
	if !c.quickIsCurrent(generation, ctx) {
		return
	}

	var errs []error
	if meshErr != nil {
		errs = append(errs, fmt.Errorf("EasyTier：%w", meshErr))
	}
	if tunnelErr != nil {
		errs = append(errs, fmt.Errorf("Cloudflare：%w", tunnelErr))
	}
	if len(errs) > 0 {
		c.quickSetError(generation, errors.Join(errs...).Error())
		c.log("小白启动部分完成："+errors.Join(errs...).Error(), "console", "WARN")
		return
	}
	c.quickSetError(generation, "")
	c.log("小白启动：主服务、EasyTier 与 Cloudflare 已发起启动", "console", "INFO")
}

func (c *Controller) ensureQuickService(ctx context.Context, generation uint64) error {
	if !c.quickUpdate(generation, "service", "正在准备主服务…") {
		return context.Canceled
	}
	if !c.waitOperationIdle(ctx, 15*time.Second) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("其他服务操作仍在进行，请稍后重试")
	}
	wasRunning, err := c.ensureQuickConfig(ctx, generation)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return context.Canceled
		}
		return fmt.Errorf("无法准备主服务配置：%w", err)
	}
	if wasRunning {
		if !c.quickUpdate(generation, "service", "正在重启主服务以应用本地证书与监听设置…") {
			return context.Canceled
		}
		if _, err := c.exclusiveWait(10*time.Second, func() (any, error) {
			if err := c.stopBackend(); err != nil {
				return nil, err
			}
			return c.startBackend()
		}); err != nil {
			return fmt.Errorf("主服务重启失败：%w", err)
		}
		return nil
	}
	if c.externalAlive() != nil {
		return nil
	}
	c.mu.RLock()
	running := c.backend != nil && c.backendState == "running"
	starting := c.backendState == "starting"
	c.mu.RUnlock()
	if running {
		return nil
	}
	if starting {
		return c.waitBackendReady(ctx, 50*time.Second)
	}
	if !c.quickUpdate(generation, "service", "正在启动主服务…") {
		return context.Canceled
	}
	if _, err := c.exclusiveWait(10*time.Second, c.startBackend); err != nil {
		return fmt.Errorf("主服务启动失败：%w", err)
	}
	return nil
}

// ensureQuickConfig 在启动主服务前自动补齐小白用户不想关心的两项设置：
//  1. 监听范围从「仅本机」改成「所有地址」——监听回环时 Cloudflare 源站虽然可用，
//     但 EasyTier 虚拟局域网无法访问本机，easytier-hint 也会拒绝下发。
//  2. 本地自签证书：缺证书或当前为 HTTP 时自动签发（或复用覆盖完整的证书），
//     并把配置切到 HTTPS；浏览器只在安全上下文里允许麦克风/剪贴板/屏幕共享。
//
// 返回 true 表示主服务正在运行、需要重启才能让新配置生效。
func (c *Controller) ensureQuickConfig(ctx context.Context, generation uint64) (bool, error) {
	config := c.store.Value
	c.mu.RLock()
	if c.active != nil {
		config = *c.active
	}
	running := c.backend != nil
	c.mu.RUnlock()

	patch := map[string]any{}
	changed := false
	if config.BindHost == "127.0.0.1" {
		patch["bindHost"] = "::"
		changed = true
		c.log("小白启动：监听范围已从「仅本机」改为「所有地址（IPv4 + IPv6）」", "console", "INFO")
	}
	domain := strings.TrimSpace(config.Domain)
	if domain == "" || !IsHostname(domain) || net.ParseIP(domain) != nil {
		domain = "localhost"
	}
	// 证书覆盖回环、局域网 IPv4 与 config.LanIP（IPv6 直连时由证书页单独签发）。
	// 已启用 HTTPS 且证书有效时不重签，复用同一本机 CA，已安装的信任继续有效。
	if !config.Https || !c.certs.Inspect().Valid {
		if !c.quickUpdate(generation, "service", "正在自动签发本地自签证书…") {
			return false, context.Canceled
		}
		if _, err := c.certs.Ensure(domain, config.LanIP); err != nil {
			return false, fmt.Errorf("自动签发本地自签证书失败：%w", err)
		}
		changed = true
		// 外部托管的主服务不由控制台拉起/重启：只补证书，不擅自切 HTTPS，
		// 否则 Cloudflare 隧道会按 https 访问仍在跑 http 的外部进程。
		if !config.Https && c.externalAlive() == nil {
			patch["https"] = true
			patch["domain"] = domain
			c.log("小白启动：已自动签发本地自签证书并启用 HTTPS", "cert", "INFO")
		} else if !config.Https {
			c.log("小白启动：已自动签发本地自签证书；主服务由外部启动，暂不切换 HTTPS", "cert", "WARN")
		} else {
			c.log("小白启动：已自动签发本地自签证书", "cert", "INFO")
		}
	}
	if len(patch) == 0 {
		return running && changed, nil
	}
	if _, err := c.store.Save(patch, nil); err != nil {
		return false, err
	}
	c.emit()
	return running && changed, nil
}

// waitOperationIdle 等其它服务操作释放 operation 槽位；不抢占，只观察。
func (c *Controller) waitOperationIdle(ctx context.Context, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if atomic.LoadInt32(&c.operation) == 0 {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(200 * time.Millisecond):
		}
	}
}

func (c *Controller) waitBackendReady(ctx context.Context, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		c.mu.RLock()
		state := c.backendState
		managed := c.backend != nil
		c.mu.RUnlock()
		if managed && state == "running" {
			return nil
		}
		if !managed && c.externalAlive() != nil {
			return nil
		}
		if state == "error" || (state == "stopped" && !managed) {
			return errors.New("主服务启动失败，请查看运行日志")
		}
		if time.Now().After(deadline) {
			return errors.New("主服务启动超时，请查看运行日志")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
}

func (c *Controller) ensureQuickComponents(ctx context.Context, generation uint64) error {
	if !c.quickUpdate(generation, "components", "正在检查 Cloudflare 与 EasyTier 组件…") {
		return context.Canceled
	}
	retried := map[string]bool{}
	for {
		if !c.quickIsCurrent(generation, ctx) {
			return context.Canceled
		}
		report := c.componentReport()
		missing := 0
		var parts []string
		for _, item := range []struct {
			spec   componentSpec
			status ComponentStatus
		}{
			{cloudflaredSpec, report.Cloudflared},
			{meshSpec, report.Mesh},
		} {
			status := item.status
			if status.Available {
				continue
			}
			if status.State == "error" {
				// 上一次下载失败留下的 error：本次一键启动再给一次机会；
				// 本次运行里已经重试过仍失败，才把原因交给界面。
				if retried[item.spec.Name] {
					message := status.Message
					if message == "" {
						message = "下载失败"
					}
					return fmt.Errorf("%s 组件下载失败：%s", componentLabel(item.spec.Name), message)
				}
				retried[item.spec.Name] = true
			}
			missing++
			if !c.components.busy(item.spec.Name) {
				if _, err := c.InstallComponent(item.spec.Name); err != nil {
					return err
				}
			}
			parts = append(parts, fmt.Sprintf("%s 组件 %d%%", componentLabel(item.spec.Name), status.Progress))
		}
		if missing == 0 {
			return nil
		}
		c.quickUpdate(generation, "components", "首次使用，正在下载组件："+strings.Join(parts, " · "))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(400 * time.Millisecond):
		}
	}
}

func componentLabel(name string) string {
	switch name {
	case componentCloudflared:
		return "Cloudflare"
	case componentMesh:
		return "EasyTier"
	case "frpc":
		return "FRP"
	}
	return name
}

func (c *Controller) startQuickMesh(ctx context.Context, generation uint64) error {
	if !c.quickUpdate(generation, "mesh", "正在准备 EasyTier 虚拟组网…") {
		return context.Canceled
	}
	if err := c.prepareQuickMeshConfig(ctx, generation); err != nil {
		return err
	}
	if !c.quickIsCurrent(generation, ctx) {
		return context.Canceled
	}
	if !c.quickUpdate(generation, "mesh", "正在启动 EasyTier 虚拟组网…") {
		return context.Canceled
	}
	if _, err := c.StartMesh(); err != nil {
		c.log("小白启动：EasyTier 启动失败："+err.Error(), "mesh", "WARN")
		return err
	}
	return nil
}

// prepareQuickMeshConfig 只补空项，不覆盖用户已经填好的网络名、密钥与对端。
// 小白场景会额外写入宿主固定虚拟 IPv4：否则单机拿不到 DHCP 地址，
// easytier-hint 不会就绪，朋友的 CLI 也就无法自动入网。
func (c *Controller) prepareQuickMeshConfig(ctx context.Context, generation uint64) error {
	cfg := c.store.Value.Mesh
	if cfg.Mode == "config" {
		return nil
	}
	changed, err := c.ensureMeshDefaults()
	if err != nil {
		return err
	}
	if changed {
		c.log("小白启动：已自动补齐 EasyTier 入网参数（网络名、密钥与宿主虚拟 IP）", "mesh", "INFO")
	}

	// peerMode=auto 时由 StartMesh 前的 applyAutoMeshPeer 统一选最快节点，这里不重复探测。
	if len(c.store.Value.Mesh.Peers) == 0 && c.store.Value.Mesh.PeerMode != "auto" {
		c.quickUpdate(generation, "mesh", "正在选择可用的 EasyTier 中继节点…")
		if best := c.pickFastestMeshPeer(ctx); best != "" {
			if _, err := c.store.SaveMesh(map[string]any{"peers": []string{best}}, nil); err != nil {
				c.log("保存 EasyTier 中继节点失败："+err.Error(), "mesh", "WARN")
			} else {
				c.log("小白启动：已自动选择 EasyTier 中继节点 "+best, "mesh", "INFO")
			}
		} else {
			c.log("小白启动：没有探测到可用的公共中继节点，EasyTier 仅支持同一局域网直连", "mesh", "WARN")
		}
	}
	return nil
}

// ensureMeshDefaults 在图形配置模式下补齐自动组网不想让用户操心的入网参数：
// 缺网络名就生成一个，缺密钥就生成一个，缺宿主固定虚拟 IP 就按主机名与网络名稳定取一个
// （单机拿不到 DHCP 地址，easytier-hint 也就不会就绪）。已有的值一律不覆盖。
// 返回 true 表示本次补齐并保存了配置。
func (c *Controller) ensureMeshDefaults() (bool, error) {
	c.meshDefaultsMu.Lock()
	defer c.meshDefaultsMu.Unlock()
	cfg := c.store.Value.Mesh
	if cfg.Mode == "config" {
		return false, nil
	}
	patch := map[string]any{}
	secret, secretErr := c.store.MeshSecret()
	secretMissing := secretErr != nil || strings.TrimSpace(secret) == ""

	if cfg.NetworkName == "" {
		patch["networkName"] = RandomMeshName()
	}
	var newSecret *string
	if secretMissing {
		generated := RandomMeshSecret()
		newSecret = &generated
	}
	if cfg.FixedIPv4 == "" {
		name := cfg.NetworkName
		if name == "" {
			if generated, ok := patch["networkName"].(string); ok {
				name = generated
			}
		}
		patch["fixedIPv4"] = autoFixedMeshIPv4(name)
	}
	if len(patch) == 0 && newSecret == nil {
		return false, nil
	}
	if _, err := c.store.SaveMesh(patch, newSecret); err != nil {
		return false, fmt.Errorf("保存 EasyTier 自动配置失败：%w", err)
	}
	return true, nil
}

// autoFixedMeshIPv4 在 EasyTier 默认虚拟网段里按主机名+网络名稳定取一个地址；
// 不同网络互不冲突，同一台机器重启后地址保持不变。
func autoFixedMeshIPv4(networkName string) string {
	sum := sha256.Sum256([]byte(meshHostname() + "|" + networkName))
	last := 2 + int(sum[0])%250
	return fmt.Sprintf("10.126.126.%d/24", last)
}

func pickFastestMeshPeer(ctx context.Context) string {
	candidates := MeshPublicPeers()
	if len(candidates) == 0 || ctx.Err() != nil {
		return ""
	}
	return fastestMeshPeer(ProbeMeshPeers(candidates))
}

func (c *Controller) startQuickTunnel(ctx context.Context, generation uint64) error {
	if !c.quickUpdate(generation, "tunnel", "正在启动 Cloudflare 隧道…") {
		return context.Canceled
	}
	if !c.quickIsCurrent(generation, ctx) {
		return context.Canceled
	}
	c.mu.RLock()
	done := c.tunnelDone
	c.mu.RUnlock()
	if done != nil {
		select {
		case <-done:
		default:
			return nil
		}
	}
	if _, err := c.StartTunnel(); err != nil {
		c.log("小白启动：Cloudflare 启动失败："+err.Error(), "tunnel", "WARN")
		return err
	}
	return nil
}

func (c *Controller) quickIsCurrent(generation uint64, ctx context.Context) bool {
	if ctx.Err() != nil {
		return false
	}
	c.quickMu.Lock()
	defer c.quickMu.Unlock()
	return c.quickGen == generation && c.quickActive
}

func (c *Controller) quickUpdate(generation uint64, step, message string) bool {
	c.quickMu.Lock()
	if c.quickGen != generation || !c.quickActive {
		c.quickMu.Unlock()
		return false
	}
	c.quickStep, c.quickMessage = step, message
	c.quickMu.Unlock()
	c.emit()
	return true
}

func (c *Controller) quickSetError(generation uint64, message string) {
	c.quickMu.Lock()
	if c.quickGen == generation {
		c.quickError = message
	}
	c.quickMu.Unlock()
	c.emit()
}

func (c *Controller) quickFail(generation uint64, err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	c.quickMu.Lock()
	if c.quickGen == generation {
		c.quickError = err.Error()
	}
	c.quickMu.Unlock()
	c.log("小白启动失败："+err.Error(), "console", "ERROR")
	c.emit()
}
