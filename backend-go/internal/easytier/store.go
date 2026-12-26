// Package easytier 保存桌面端上报的 EasyTier 组网连接提示。
//
// 桌面端控制器运行 easytier-core；CLI 从 Cloudflare 连上后端后，如果服务端
// 同时开启了 EasyTier，就可以凭这份提示自动入网并切换到虚拟局域网直连。
// 网络密钥只在桌面端与后端进程内存之间流动：不落库、不写日志、也不提供给
// 未注册的 HTTP 请求。状态由桌面端心跳刷新，过期自动失效，避免组网已经停了
// 还向 CLI 提示一条连不上的配置。
package easytier

import (
	"errors"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultTTL 是桌面端上报状态的最长有效期：桌面端每 20 秒心跳一次，
// 90 秒足够覆盖三次丢失；停止组网或退出后不再续期，提示自动过期。
const DefaultTTL = 90 * time.Second

// Hint 是下发给 CLI 的 EasyTier 连接提示。
// NetworkSecret 是自动入网必需的凭据，只随 socket 事件发给已注册的 CLI，
// 页面展示时应使用 Public() 结果。
type Hint struct {
	Ready         bool     `json:"ready"`
	NetworkName   string   `json:"networkName,omitempty"`
	NetworkSecret string   `json:"networkSecret,omitempty"`
	Peers         []string `json:"peers,omitempty"`
	HostVirtualIP string   `json:"hostVirtualIP,omitempty"`
	HostPort      int      `json:"hostPort,omitempty"`
	Scheme        string   `json:"scheme,omitempty"`
	AccessURL     string   `json:"accessURL,omitempty"`
	Reason        string   `json:"reason,omitempty"`
	UpdatedAt     int64    `json:"updatedAt,omitempty"`
}

// Store 是进程级的 EasyTier 提示存储，只保存最近一次桌面端上报。
type Store struct {
	mu      sync.RWMutex
	ttl     time.Duration
	now     func() time.Time
	current *Hint
	at      time.Time
}

// NewStore 构造默认 TTL 的提示存储。
func NewStore() *Store {
	return &Store{ttl: DefaultTTL, now: time.Now}
}

// NewStoreWithTTL 允许测试指定有效期。
func NewStoreWithTTL(ttl time.Duration) *Store {
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	return &Store{ttl: ttl, now: time.Now}
}

// Update 覆盖当前提示；ready=false 表示服务端组网已停止/不可用，直接清空。
// 就绪时必须校验网络名、密钥、虚拟 IP、端口与协议，避免桌面端上报半成品
// 让 CLI 把服务器地址切到一个连不上的地方。
func (s *Store) Update(h Hint) error {
	if s == nil {
		return nil
	}
	if !h.Ready {
		s.mu.Lock()
		s.current = nil
		s.at = time.Time{}
		s.mu.Unlock()
		return nil
	}
	name := strings.TrimSpace(h.NetworkName)
	if name == "" {
		return errors.New("缺少网络名称")
	}
	if h.NetworkSecret == "" {
		return errors.New("缺少网络密钥")
	}
	hostIP := strings.TrimSpace(h.HostVirtualIP)
	parsed := net.ParseIP(hostIP)
	if parsed == nil || parsed.To4() == nil {
		return errors.New("宿主虚拟 IP 无效")
	}
	if h.HostPort < 1 || h.HostPort > 65535 {
		return errors.New("宿主端口无效")
	}
	scheme := strings.ToLower(strings.TrimSpace(h.Scheme))
	if scheme == "" {
		scheme = "http"
	}
	if scheme != "http" && scheme != "https" {
		return errors.New("访问协议无效")
	}
	peers := make([]string, 0, len(h.Peers))
	for _, raw := range h.Peers {
		peer := strings.TrimSpace(raw)
		if peer == "" {
			continue
		}
		// 面板最多填写 4 条；这里放宽到 8 条，防止桌面端异常上报无界列表。
		if len(peer) > 256 || len(peers) >= 8 {
			return errors.New("对端地址无效")
		}
		peers = append(peers, peer)
	}
	accessURL := strings.TrimSpace(h.AccessURL)
	if accessURL == "" {
		accessURL = scheme + "://" + hostIP + ":" + strconv.Itoa(h.HostPort) + "/"
	}
	clean := Hint{
		Ready:         true,
		NetworkName:   name,
		NetworkSecret: h.NetworkSecret,
		Peers:         peers,
		HostVirtualIP: hostIP,
		HostPort:      h.HostPort,
		Scheme:        scheme,
		AccessURL:     accessURL,
		UpdatedAt:     s.now().UnixMilli(),
	}
	s.mu.Lock()
	s.current = &clean
	s.at = s.now()
	s.mu.Unlock()
	return nil
}

// Snapshot 返回当前未过期的提示。过期后清掉内存里的密钥副本，
// 下一次桌面端心跳会重新写入。
func (s *Store) Snapshot() (Hint, bool) {
	if s == nil {
		return Hint{}, false
	}
	s.mu.RLock()
	current, at, ttl := s.current, s.at, s.ttl
	now := s.now()
	s.mu.RUnlock()
	if current == nil {
		return Hint{}, false
	}
	if now.Sub(at) > ttl {
		s.mu.Lock()
		if s.current == current && s.now().Sub(s.at) > s.ttl {
			s.current = nil
			s.at = time.Time{}
		}
		s.mu.Unlock()
		return Hint{}, false
	}
	out := *current
	out.Peers = append([]string(nil), current.Peers...)
	return out, true
}

// Public 返回可以展示给页面的字段（不含网络密钥）。
func (h Hint) Public() map[string]any {
	return map[string]any{
		"ready":         h.Ready,
		"networkName":   h.NetworkName,
		"hostVirtualIP": h.HostVirtualIP,
		"hostPort":      h.HostPort,
		"scheme":        h.Scheme,
		"accessURL":     h.AccessURL,
		"updatedAt":     h.UpdatedAt,
	}
}
