package controller

// EasyTier 虚拟组网对外接口：桌面对话框只认这几个动作，不直接碰 MeshManager。

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

// autoMeshReselectGap 是「所选服务器连不上后重新自动选择」的冷却时间：
// 同一故障期内不反复探测/换节点，换节点会改变 peers 并连带更新分享提取码。
const autoMeshReselectGap = 2 * time.Minute

// StartMesh 用已保存的配置入网，并把「打开控制台时自动入网」记进配置。
func (c *Controller) StartMesh() (MeshStatus, error) {
	c.meshStartMu.Lock()
	defer c.meshStartMu.Unlock()
	// 自动组网默认开启时还没有网络名/密钥，入网前先补齐；已有值一律保留。
	// 关闭自动组网后手动点「保存并入网」仍走原来的严格校验，不悄悄改用户清空的值。
	if c.store.Value.Mesh.Enabled {
		if _, err := c.ensureMeshDefaults(); err != nil {
			return c.mesh.Snapshot(), err
		}
	}
	// 自动组网：仅首次入网（peers 为空）时探测内置公共中继，选延迟最低的一个写回 peers；
	// 已有选定服务器时不再重选，避免 peers 变化导致分享提取码更换。
	if err := c.applyAutoMeshPeer(context.Background()); err != nil {
		c.log("自动选择 EasyTier 中继节点失败："+err.Error(), "mesh", "WARN")
	}
	config := c.store.Value
	secret, err := c.store.MeshSecret()
	if err != nil {
		return c.mesh.Snapshot(), errors.New("组网密钥无法解密，请重新填写网络密钥")
	}
	if config.Mesh.Mode == "config" {
		// 配置文件模式下名称与密钥都写在用户那份 TOML 里，面板字段不参与。
		if _, statErr := os.Stat(c.MeshCustomPath()); statErr != nil {
			return c.mesh.Snapshot(), errors.New("请先在配置文件模式下保存 EasyTier 配置")
		}
	} else {
		if config.Mesh.NetworkName == "" {
			return c.mesh.Snapshot(), errors.New("请先填写网络名称与网络密钥")
		}
		if err := MeshSecretValid(secret); err != nil {
			return c.mesh.Snapshot(), errors.New("请先填写网络密钥")
		}
	}
	if !config.Mesh.Enabled {
		if _, err := c.store.SaveMesh(map[string]any{"enabled": true}, nil); err != nil {
			return c.mesh.Snapshot(), err
		}
	}
	meshConfig := c.store.Value.Mesh
	var status MeshStatus
	if c.mesh.Running() {
		// 已在运行时按最新配置（含自动选出的对端）重新入网；没变化不会重启。
		status, _, err = c.mesh.Reconfigure(meshConfig, secret)
	} else {
		status, err = c.mesh.Start(meshConfig, secret)
	}
	if err != nil {
		// 起不来就不要留下「自动入网」的开关，否则每次打开控制台都重复失败。
		if _, revertErr := c.store.SaveMesh(map[string]any{"enabled": false}, nil); revertErr != nil {
			c.log("回滚组网开关失败："+revertErr.Error(), "mesh", "WARN")
		}
		return status, err
	}
	c.log("EasyTier 虚拟组网已启动："+status.VirtualIP, "mesh", "INFO")
	return status, nil
}

// SetAutoMesh 对应控制台「自动组网」开关：开启时补齐入网参数并立即启动，
// 关闭时停止组网并取消自动入网。组网组件未下载时拒绝开启。
func (c *Controller) SetAutoMesh(enabled bool) (MeshStatus, error) {
	if !enabled {
		return c.StopMesh()
	}
	if !c.mesh.Available() {
		return c.mesh.Snapshot(), errors.New("组网组件尚未下载，请先下载 EasyTier 组件后再开启自动组网")
	}
	if _, err := c.ensureMeshDefaults(); err != nil {
		return c.mesh.Snapshot(), err
	}
	return c.StartMesh()
}

// probeMeshPeerList 走可注入的探测函数，方便单测替换真实网络请求。
func (c *Controller) probeMeshPeerList(list []string) []MeshPeerProbe {
	if c.meshPeerProbe != nil {
		return c.meshPeerProbe(append([]string{}, list...))
	}
	return ProbeMeshPeers(list)
}

// pickFastestMeshPeer 探测内置公共中继并返回延迟最低的可达节点；没有可达节点返回空串。
func (c *Controller) pickFastestMeshPeer(ctx context.Context) string {
	candidates := MeshPublicPeers()
	if len(candidates) == 0 {
		return ""
	}
	if ctx.Err() != nil {
		return ""
	}
	return fastestMeshPeer(c.probeMeshPeerList(candidates))
}

// applyAutoMeshPeer 在 peerMode=auto 且图形配置模式下，**首次**入网（尚未选定对端）时
// 探测内置公共中继，把延迟最低的可达节点写入 peers（只写最快的这一个）。
//
// 选定之后启动/自动入网都不再重新探测：peers 是入网参数的一部分，变化会导致参数摘要
// 变化、分享提取码随之更换。只有之后发现所选服务器连不上时，才由
// maybeReselectAutoMeshPeer 重新进入自动选择流程。全部不可达时保留原 peers；
// 配置文件模式的对端由用户 TOML 决定，不参与自动选择。
func (c *Controller) applyAutoMeshPeer(ctx context.Context) error {
	config := c.store.Value
	if config.Mesh.Mode == "config" || config.Mesh.PeerMode != "auto" {
		return nil
	}
	if len(config.Mesh.Peers) > 0 {
		return nil
	}
	best := c.pickFastestMeshPeer(ctx)
	if best == "" {
		c.log("自动组网：没有探测到可用的公共中继节点，保留现有对端地址", "mesh", "WARN")
		return nil
	}
	if _, err := c.store.SaveMesh(map[string]any{"peers": []string{best}}, nil); err != nil {
		return err
	}
	c.log("自动组网：已选择延迟最低的公共中继节点 "+best, "mesh", "INFO")
	return nil
}

// maybeReselectAutoMeshPeer 在自动模式下检查所选服务器是否连不上：只有 EasyTier
// 明确报出「对端连接失败」（status.Message == meshPeerErrorMessage）且组网正在运行时，
// 才重新进入自动选择流程。重选写入新 peers 后参数摘要变化，随后的 easyShare 发布
// 逻辑会自动换发提取码并发布。带冷却时间，正常时 0 探测、0 请求。
func (c *Controller) maybeReselectAutoMeshPeer(ctx context.Context) {
	config := c.store.Value
	if config.Mesh.Mode == "config" || config.Mesh.PeerMode != "auto" || len(config.Mesh.Peers) == 0 {
		return
	}
	if c.mesh == nil {
		return
	}
	status := c.mesh.Snapshot()
	if status.State != "running" || status.Message != meshPeerErrorMessage {
		return
	}
	c.meshReselectMu.Lock()
	if !c.meshReselectAt.IsZero() && time.Since(c.meshReselectAt) < autoMeshReselectGap {
		c.meshReselectMu.Unlock()
		return
	}
	c.meshReselectAt = time.Now()
	c.meshReselectMu.Unlock()
	c.reselectAutoMeshPeer(ctx)
}

// reselectAutoMeshPeer 重新探测内置公共中继并选出延迟最低的可达节点替换当前对端。
// 最快节点仍是当前节点、或没有可达节点时保持原 peers 不动（不改动提取码）。
func (c *Controller) reselectAutoMeshPeer(ctx context.Context) bool {
	config := c.store.Value
	if config.Mesh.Mode == "config" || config.Mesh.PeerMode != "auto" || len(config.Mesh.Peers) == 0 {
		return false
	}
	best := c.pickFastestMeshPeer(ctx)
	if best == "" {
		c.log("自动组网：所选服务器连接不上，且没有其它可用的公共中继，保留现有对端地址", "mesh", "WARN")
		return false
	}
	for _, peer := range config.Mesh.Peers {
		if peer == best {
			return false
		}
	}
	if _, err := c.store.SaveMesh(map[string]any{"peers": []string{best}}, nil); err != nil {
		c.log("自动重选 EasyTier 中继节点失败："+err.Error(), "mesh", "WARN")
		return false
	}
	c.log("自动组网：所选服务器连接不上，已重新选择 "+best, "mesh", "INFO")
	return true
}

// StopMesh 停止组网，并取消自动入网。
func (c *Controller) StopMesh() (MeshStatus, error) {
	c.meshStartMu.Lock()
	defer c.meshStartMu.Unlock()
	if _, err := c.store.SaveMesh(map[string]any{"enabled": false}, nil); err != nil {
		return c.mesh.Snapshot(), err
	}
	status, err := c.mesh.Stop()
	if err != nil {
		return status, err
	}
	c.log("EasyTier 虚拟组网已停止", "mesh", "INFO")
	return status, nil
}

// SaveMesh 保存组网配置；运行中且入网参数变了就按新参数重新入网。
func (c *Controller) SaveMesh(input map[string]any, secret *string) (Config, error) {
	config, err := c.store.SaveMesh(input, secret)
	if err != nil {
		return config, err
	}
	if !c.mesh.Running() {
		c.log("组网配置已保存", "mesh", "INFO")
		return config, nil
	}
	plain, decryptErr := c.store.MeshSecret()
	if decryptErr != nil || plain == "" {
		return config, nil
	}
	_, restarted, restartErr := c.mesh.Reconfigure(config.Mesh, plain)
	if restartErr != nil {
		return config, restartErr
	}
	if restarted {
		c.log("组网配置已变更，已按新参数重新入网", "mesh", "INFO")
	} else {
		c.log("组网配置已保存", "mesh", "INFO")
	}
	return config, nil
}

// NewMeshCredentials 生成一组新的网络名称与密钥；不落盘，等用户点保存时才写，
// 避免「生成了但没保存」让运行中的节点与配置里记录的凭据对不上。
func (c *Controller) NewMeshCredentials() map[string]any {
	return map[string]any{"networkName": RandomMeshName(), "networkSecret": RandomMeshSecret()}
}

// meshCredentials 返回当前生效的 EasyTier 网络名与密钥。
// form 模式的密钥存在加密存储里；config 模式以用户那份 TOML 为准。
func (c *Controller) meshCredentials() (name, secret string, err error) {
	config := c.store.Value
	if config.Mesh.Mode == "config" {
		raw, readErr := os.ReadFile(c.MeshCustomPath())
		if readErr != nil {
			return "", "", errors.New("请先在配置文件模式下保存 EasyTier 配置")
		}
		name, secret = meshIdentityFromTOML(string(raw))
		if name == "" || secret == "" {
			return "", "", errors.New("配置文件里缺少 network_name 或 network_secret")
		}
		return name, secret, nil
	}
	value, secretErr := c.store.MeshSecret()
	if secretErr != nil {
		return "", "", errors.New("组网密钥无法解密，请重新填写网络密钥")
	}
	if strings.TrimSpace(value) == "" {
		return "", "", errors.New("请先填写网络密钥")
	}
	if strings.TrimSpace(config.Mesh.NetworkName) == "" {
		return "", "", errors.New("请先填写网络名称")
	}
	return config.Mesh.NetworkName, value, nil
}

// MeshInvite 生成可以整段发给朋友的入网说明。
func (c *Controller) MeshInvite() (string, error) {
	config := c.effectiveConfig()
	name, secret, err := c.meshCredentials()
	if err != nil {
		return "", err
	}
	meshConfig := config.Mesh
	meshConfig.NetworkName = name
	return meshInvite(meshConfig, secret, c.mesh.Snapshot(), config.Port, config.Https), nil
}

// MeshCLIInvite 生成给 ZViewer CLI 观众的一键入网参数：复制后粘贴到 CLI 的
// EasyTier 页面即可加入当前虚拟局域网。
func (c *Controller) MeshCLIInvite() (string, error) {
	config := c.effectiveConfig()
	name, secret, err := c.meshCredentials()
	if err != nil {
		return "", err
	}
	meshConfig := config.Mesh
	meshConfig.NetworkName = name
	return meshCLIInvite(meshConfig, secret, c.mesh.Snapshot(), config.Port, config.Https), nil
}

// effectiveConfig 返回当前生效的配置：主服务运行中优先用 active，否则退回已保存配置。
func (c *Controller) effectiveConfig() Config {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.active != nil {
		out := *c.active
		out.Mesh = c.store.Value.Mesh
		return out
	}
	return c.store.Value
}

// ProbePublicPeers 测试公共中继节点的可用性；list 为空时测全部内置候选。
// 结果只用于展示与「一键填写」，不会写进配置。
func (c *Controller) ProbePublicPeers(list []string) []MeshPeerProbe {
	if len(list) == 0 {
		list = MeshPublicPeers()
	}
	results := c.probeMeshPeerList(list)
	usable := 0
	for _, item := range results {
		if item.State == "ok" {
			usable++
		}
	}
	c.log(fmt.Sprintf("公共对端服务器探测完成：%d/%d 可连接", usable, len(results)), "mesh", "INFO")
	return results
}

// AutoStartMesh 在控制台启动后按配置入网；失败只记日志，不阻塞界面。
func (c *Controller) AutoStartMesh() {
	// 心跳与启动时的一次同步不依赖组网是否开启：后端重启后也能重新拿到状态
	c.startEasytierHintLoop()
	// 与手动/小白启动共用同一把锁：组件下载完成后的自动入网不会与一键启动并发拉起两个内核。
	c.meshStartMu.Lock()
	defer c.meshStartMu.Unlock()
	config := c.store.Value
	if !config.Mesh.Enabled {
		return
	}
	// 默认开启的自动组网第一次启动时还没有入网参数，先补齐再判断组件是否就绪；
	// 这样组件下载完成后可以直接接着自动入网。
	if _, err := c.ensureMeshDefaults(); err != nil {
		c.log("自动补齐 EasyTier 入网参数失败："+err.Error(), "mesh", "WARN")
		return
	}
	config = c.store.Value
	if !config.Mesh.Enabled {
		return
	}
	if !c.mesh.Available() {
		// 组件是按需下载的：没下载时不要当成故障反复重试，只说一句话。
		c.log("组网组件尚未下载，已跳过自动入网", "mesh", "WARN")
		return
	}
	if err := c.applyAutoMeshPeer(context.Background()); err != nil {
		c.log("自动选择 EasyTier 中继节点失败："+err.Error(), "mesh", "WARN")
	}
	config = c.store.Value
	secret, err := c.store.MeshSecret()
	// 配置文件模式下密钥写在用户那份 TOML 里，本地密钥可以为空。
	if config.Mesh.Mode != "config" && (err != nil || secret == "") {
		c.log("组网密钥不可用，已跳过自动入网", "mesh", "WARN")
		return
	}
	if _, err := c.mesh.Start(config.Mesh, secret); err != nil {
		c.log("自动入网未完成："+err.Error(), "mesh", "WARN")
	}
}
