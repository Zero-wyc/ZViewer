package anich

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// defaultBootstrap 是首次启动时探/config 的引导域名；实际 baseUrl 以 /check/api 为准
var defaultBootstrap = []string{
	"https://anich.sends.eu.org",
	"https://eo.api.anich.sends.eu.org.cdn.cloudflare.net",
}

// CurrentConfig 返回有效配置：TTL 内直接用缓存，过期后单飞刷新；
// 刷新失败时在 stale 窗口内沿用上次成功配置
func (c *Client) CurrentConfig(ctx context.Context) (*Config, error) {
	for {
		c.configMu.Lock()
		now := c.clientNow()
		if c.config != nil &&
			now.Sub(c.lastAttempt) < c.configTTL &&
			now.Sub(c.lastSuccess) <= c.configStale {
			cfg := c.config
			c.configMu.Unlock()
			return cfg, nil
		}
		if c.loading {
			wait := c.loadCh
			c.configMu.Unlock()
			select {
			case <-wait:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		c.loading = true
		wait := make(chan struct{})
		c.loadCh = wait
		previous := c.config
		c.configMu.Unlock()

		fetched, err := c.fetchConfig(ctx, previous)

		c.configMu.Lock()
		now = c.clientNow()
		c.lastAttempt = now
		if err == nil {
			c.config = fetched
			c.lastSuccess = now
		} else if c.config != nil && now.Sub(c.lastSuccess) <= c.configStale {
			// stale-if-error：保留旧配置，这次刷新失败按成功返回
			logConfigFallback(err)
			fetched = c.config
			err = nil
		}
		c.loading = false
		close(wait)
		c.configMu.Unlock()
		return fetched, err
	}
}

// fetchConfig 依次尝试上次配置里的域名与默认 bootstrap
func (c *Client) fetchConfig(ctx context.Context, previous *Config) (*Config, error) {
	var lastErr error
	for _, base := range c.configCandidates(previous) {
		status, body, _, err := c.doRequest(ctx, base+"/check/api", nil, configReqTimeout)
		if err != nil {
			if errors.Is(err, ErrRateLimited) {
				return nil, err
			}
			lastErr = err
			continue
		}
		if status != http.StatusOK {
			lastErr = fmt.Errorf("AniCh 配置接口返回 %d", status)
			continue
		}
		var cfg Config
		if err := json.Unmarshal(body, &cfg); err != nil {
			lastErr = fmt.Errorf("AniCh 配置解析失败: %w", err)
			continue
		}
		cfg.normalize(base)
		if cfg.BaseURL == "" {
			lastErr = errors.New("AniCh 配置缺少 baseUrl")
			continue
		}
		return &cfg, nil
	}
	if lastErr == nil {
		lastErr = errors.New("无可用 AniCh 配置地址")
	}
	return nil, fmt.Errorf("获取 AniCh 配置失败: %w", lastErr)
}

func (c *Client) configCandidates(previous *Config) []string {
	candidates := make([]string, 0, len(defaultBootstrap)+8)
	seen := make(map[string]struct{}, len(defaultBootstrap)+8)
	add := func(raw string) {
		base := normalizeBaseURL(raw)
		if base == "" {
			return
		}
		if _, ok := seen[base]; ok {
			return
		}
		seen[base] = struct{}{}
		candidates = append(candidates, base)
	}
	if previous != nil {
		add(previous.BaseURL)
		for _, item := range previous.APIS {
			add(item)
		}
	}
	for _, item := range defaultBootstrap {
		add(item)
	}
	return candidates
}

// normalize 清洗地址并保证 BaseURL 非空、APIS 去重且首项为 BaseURL
func (c *Config) normalize(fallbackBase string) {
	c.BaseURL = normalizeBaseURL(c.BaseURL)
	if c.BaseURL == "" {
		c.BaseURL = normalizeBaseURL(fallbackBase)
	}
	apis := make([]string, 0, len(c.APIS)+1)
	seen := make(map[string]struct{}, len(c.APIS)+1)
	add := func(raw string) {
		base := normalizeBaseURL(raw)
		if base == "" {
			return
		}
		if _, ok := seen[base]; ok {
			return
		}
		seen[base] = struct{}{}
		apis = append(apis, base)
	}
	add(c.BaseURL)
	for _, item := range c.APIS {
		add(item)
	}
	c.APIS = apis
}

func normalizeBaseURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return ""
	}
	return strings.TrimRight(trimmed, "/")
}
