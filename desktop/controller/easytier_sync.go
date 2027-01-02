package controller

// 把本机 EasyTier 组网状态同步给后端。
//
// CLI 从 Cloudflare 连上后端之后，需要一份能自动入网的提示（网络名、密钥、
// 服务端虚拟 IP、端口与协议）才会切换到虚拟局域网直连。桌面端是唯一知道
// 这些信息的一方，所以由控制器主动上报；后端只保存在内存里并设置 TTL。

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// easytierHintPath 是后端接收桌面端上报的接口路径。
	easytierHintPath = "/api/desktop/easytier"
	// easytierHintHeartbeat 是心跳周期：后端 TTL 是 90 秒，20 秒一次足够覆盖丢包。
	easytierHintHeartbeat = 20 * time.Second
	// easytierHintDedup 避免组网状态短时间重复变化时连续打后端。
	easytierHintDedup = 8 * time.Second
	// easytierHintErrorLogGap 限制同步失败日志的频率，服务未启动时不刷屏。
	easytierHintErrorLogGap = 2 * time.Minute
)

type easytierHintPayload struct {
	Ready         bool     `json:"ready"`
	Reason        string   `json:"reason,omitempty"`
	NetworkName   string   `json:"networkName,omitempty"`
	NetworkSecret string   `json:"networkSecret,omitempty"`
	Peers         []string `json:"peers,omitempty"`
	HostVirtualIP string   `json:"hostVirtualIP,omitempty"`
	HostPort      int      `json:"hostPort,omitempty"`
	Scheme        string   `json:"scheme,omitempty"`
	AccessURL     string   `json:"accessURL,omitempty"`
}

// meshChanged 是 MeshManager 状态变化后的统一出口：
// 先推界面快照，再把新的组网状态同步给后端。
func (c *Controller) meshChanged() {
	c.emit()
	go c.syncEasytierHint()
}

// startEasytierHintLoop 启动心跳，保证后端重启、漏包或 TTL 过期后能自动恢复。
// 只启动一次；不依赖组网是否开启（未开启时上报 ready=false）。
func (c *Controller) startEasytierHintLoop() {
	c.easytierLoopOnce.Do(func() {
		go func() {
			c.syncEasytierHint()
			ticker := time.NewTicker(easytierHintHeartbeat)
			defer ticker.Stop()
			for range ticker.C {
				c.syncEasytierHint()
			}
		}()
	})
}

// easytierPeers 组装给 CLI 的引导地址：用户填写的对端地址，再加上本机局域网
// 地址（EasyTier 监听端口）。同一局域网里的 CLI 不必预先知道宿主 IP 也能入网。
func easytierPeers(config Config) []string {
	seen := make(map[string]bool)
	out := make([]string, 0, len(config.Mesh.Peers)+3)
	add := func(peer string) {
		peer = strings.TrimSpace(peer)
		if peer == "" || seen[peer] {
			return
		}
		// 192.168.0.0/16 只有同一局域网里的设备能连上；手机走蜂窝或公网时永远连不上，
		// 留在引导地址里只会让 EasyTier 一直重试。自动加入的局域网地址与用户填写的都排除。
		if _, host, _, splitErr := splitMeshURI(peer); splitErr == nil && isLAN192168Host(host) {
			return
		}
		seen[peer] = true
		out = append(out, peer)
	}
	for _, peer := range config.Mesh.Peers {
		add(peer)
	}
	port := config.Mesh.ListenPort
	if port <= 0 {
		port = MeshDefaultPort
	}
	for _, ip := range meshLanIPv4s() {
		add("tcp://" + net.JoinHostPort(ip, strconv.Itoa(port)))
	}
	return out
}

// isLAN192168Host 判断对端主机是否在 192.168.0.0/16 网段。
func isLAN192168Host(host string) bool {
	ip := net.ParseIP(host).To4()
	return ip != nil && ip[0] == 192 && ip[1] == 168
}

// buildEasytierHint 根据当前配置与组网状态生成提示；未就绪时返回 ready=false。
// 放在独立函数里是为了让单元测试不依赖真实的 easytier-core 进程。
func buildEasytierHint(config Config, virtualIP, networkName, networkSecret string, peers []string) easytierHintPayload {
	if strings.TrimSpace(config.BindHost) == "127.0.0.1" {
		return easytierHintPayload{Ready: false, Reason: "服务仅监听本机回环，虚拟局域网无法访问"}
	}
	hostIP := virtualIPv4(strings.TrimSpace(virtualIP))
	parsed := net.ParseIP(hostIP)
	if parsed == nil || parsed.To4() == nil || config.Port < 1 || config.Port > 65535 {
		return easytierHintPayload{Ready: false, Reason: "EasyTier 尚未分配虚拟 IP"}
	}
	if strings.TrimSpace(networkName) == "" || networkSecret == "" {
		return easytierHintPayload{Ready: false, Reason: "缺少 EasyTier 网络名称或密钥"}
	}
	scheme := "http"
	if config.Https {
		scheme = "https"
	}
	cleanPeers := make([]string, 0, len(peers))
	for _, peer := range peers {
		if trimmed := strings.TrimSpace(peer); trimmed != "" {
			cleanPeers = append(cleanPeers, trimmed)
		}
	}
	return easytierHintPayload{
		Ready:         true,
		NetworkName:   networkName,
		NetworkSecret: networkSecret,
		Peers:         cleanPeers,
		HostVirtualIP: hostIP,
		HostPort:      config.Port,
		Scheme:        scheme,
		AccessURL:     fmt.Sprintf("%s://%s:%d/", scheme, hostIP, config.Port),
	}
}

// easytierHint 汇总当前状态。组网没跑或没有虚拟 IP 时直接返回未就绪，
// 不去解密密钥或读配置文件。
func (c *Controller) easytierHint() easytierHintPayload {
	c.mu.RLock()
	active := c.active
	c.mu.RUnlock()
	config := c.store.Value
	// 主服务运行中时以 active 为准的只有监听地址/端口/协议；组网参数始终取
	// 最新保存值，自动组网刚选出的对端才能随提示下发给客户端。
	if active != nil {
		config.Port = active.Port
		config.Https = active.Https
		config.BindHost = active.BindHost
	}
	if c.mesh == nil {
		return easytierHintPayload{Ready: false, Reason: "EasyTier 未就绪"}
	}
	status := c.mesh.Snapshot()
	if status.State != "running" || virtualIPv4(status.VirtualIP) == "" {
		return easytierHintPayload{Ready: false, Reason: "EasyTier 未就绪"}
	}
	if strings.TrimSpace(config.BindHost) == "127.0.0.1" {
		return easytierHintPayload{Ready: false, Reason: "服务仅监听本机回环，虚拟局域网无法访问"}
	}
	name, secret, err := c.meshCredentials()
	if err != nil {
		return easytierHintPayload{Ready: false, Reason: err.Error()}
	}
	return buildEasytierHint(config, status.VirtualIP, name, secret, easytierPeers(config))
}

// backendReachable 判断当前是否有可供上报的后端实例（托管或外部发现）。
func (c *Controller) backendReachable() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.backend != nil || c.external != nil
}

// syncEasytierHint 把当前提示 PUT 给后端。后端把密钥保存在内存中，接口只接受
// 桌面壳令牌且必须是本机直连；这里不带任何查询参数，避免敏感信息进访问日志。
func (c *Controller) syncEasytierHint() {
	// 自动组网：只在 EasyTier 报告所选服务器连不上时才重新选最快节点（带冷却），
	// 选出的新 peers 会让下面的发布逻辑自动换发新提取码；正常情况下这里不探测、不发请求。
	c.maybeReselectAutoMeshPeer(context.Background())
	payload := c.easytierHint()
	// 提取码分享不依赖本机后端：每次触发时幂等检查一次，参数没变时 0 请求。
	c.tryPublishEasyShare(payload)
	if !c.backendReachable() {
		return
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return
	}
	key := string(body)
	now := time.Now()
	c.easytierSyncMu.Lock()
	if key == c.easytierLastBody && now.Sub(c.easytierLastSentAt) < easytierHintDedup {
		c.easytierSyncMu.Unlock()
		return
	}
	c.easytierSyncMu.Unlock()

	base := strings.TrimRight(c.WebURL(), "/")
	if base == "" {
		return
	}
	request, err := http.NewRequest(http.MethodPut, base+easytierHintPath, bytes.NewReader(body))
	if err != nil {
		return
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Desktop-Token", c.desktopToken)
	client := c.LocalHTTPClient(3 * time.Second)
	response, err := client.Do(request)
	if err != nil {
		c.noteEasytierSyncError("EasyTier 连接提示同步失败：" + err.Error())
		return
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		c.noteEasytierSyncError(fmt.Sprintf("EasyTier 连接提示同步被拒绝（HTTP %d）", response.StatusCode))
		return
	}
	c.easytierSyncMu.Lock()
	c.easytierLastBody = key
	c.easytierLastSentAt = now
	c.easytierSyncMu.Unlock()
}

// noteEasytierSyncError 限频记录同步失败，避免后端未启动时每 20 秒刷一条日志。
func (c *Controller) noteEasytierSyncError(message string) {
	c.easytierSyncMu.Lock()
	now := time.Now()
	if !c.easytierErrorAt.IsZero() && now.Sub(c.easytierErrorAt) < easytierHintErrorLogGap {
		c.easytierSyncMu.Unlock()
		return
	}
	c.easytierErrorAt = now
	c.easytierSyncMu.Unlock()
	c.log(message, "mesh", "WARN")
}
