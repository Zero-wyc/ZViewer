package controller

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Quick Tunnel 的 429 冷却记录持久化在状态目录：重启桌面端/重新点击启动
// 都不会重置 Cloudflare 的限流窗口，避免用户反复点「启动/刷新」把冷却越拖越长。
var (
	tunnelCooldownBase = 15 * time.Minute
	tunnelCooldownMax  = time.Hour
	tunnelCooldownTTL  = 24 * time.Hour
)

type tunnelCooldownRecord struct {
	Until      int64  `json:"until"`
	Strikes    int    `json:"strikes"`
	RecordedAt int64  `json:"recordedAt"`
	Reason     string `json:"reason,omitempty"`
}

type tunnelCooldownError struct {
	Until     time.Time
	Remaining time.Duration
}

func (e *tunnelCooldownError) Error() string {
	return fmt.Sprintf("Cloudflare Quick Tunnel 仍处于限流冷却中，约 %s 后可重试", formatTunnelCooldown(e.Remaining))
}

const tunnelCooldownCode = "cloudflared_rate_limited_cooldown"

func formatTunnelCooldown(remaining time.Duration) string {
	if remaining < 0 {
		remaining = 0
	}
	if remaining < time.Minute {
		seconds := int(remaining.Round(time.Second) / time.Second)
		if seconds < 1 {
			seconds = 1
		}
		return fmt.Sprintf("%d 秒", seconds)
	}
	minutes := int((remaining + time.Minute - 1) / time.Minute)
	return fmt.Sprintf("%d 分钟", minutes)
}

func (c *Controller) tunnelCooldownPath() string {
	return filepath.Join(c.dir, "tunnel-cooldown.json")
}

func (c *Controller) loadTunnelCooldown() tunnelCooldownRecord {
	if c == nil || c.dir == "" {
		return tunnelCooldownRecord{}
	}
	raw, err := os.ReadFile(c.tunnelCooldownPath())
	if err != nil {
		return tunnelCooldownRecord{}
	}
	var record tunnelCooldownRecord
	if json.Unmarshal(raw, &record) != nil {
		return tunnelCooldownRecord{}
	}
	return record
}

// checkTunnelCooldown 在真正创建隧道前拦截冷却窗口，返回剩余时间提示。
func (c *Controller) checkTunnelCooldown() error {
	record := c.loadTunnelCooldown()
	if record.Until <= 0 {
		return nil
	}
	until := time.UnixMilli(record.Until)
	remaining := time.Until(until)
	if remaining <= 0 {
		return nil
	}
	return &tunnelCooldownError{Until: until, Remaining: remaining}
}

// recordTunnelRateLimit 记录一次 429：首次 15 分钟，连续触发翻倍，最长 1 小时。
// 成功建好隧道后由 clearTunnelCooldown 清空，重新从 15 分钟开始。
func (c *Controller) recordTunnelRateLimit(reason string) time.Time {
	now := time.Now()
	record := c.loadTunnelCooldown()
	if record.RecordedAt > 0 && now.Sub(time.UnixMilli(record.RecordedAt)) > tunnelCooldownTTL {
		record.Strikes = 0
	}
	record.Strikes++
	duration := tunnelCooldownBase
	for i := 1; i < record.Strikes && duration < tunnelCooldownMax; i++ {
		duration *= 2
	}
	if duration > tunnelCooldownMax {
		duration = tunnelCooldownMax
	}
	until := now.Add(duration)
	record.Until = until.UnixMilli()
	record.RecordedAt = now.UnixMilli()
	record.Reason = clipText(reason, 160)
	if c != nil && c.dir != "" {
		if raw, err := json.Marshal(record); err == nil {
			_ = os.MkdirAll(c.dir, 0o755)
			_ = Atomic(c.tunnelCooldownPath(), string(raw))
		}
	}
	return until
}

func (c *Controller) clearTunnelCooldown() {
	if c == nil || c.dir == "" {
		return
	}
	_ = os.Remove(c.tunnelCooldownPath())
}

func isTunnelRateLimited(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errTunnelRateLimited) {
		return true
	}
	var exit *cloudflaredExitError
	return errors.As(err, &exit) && exit.ErrorCode == "cloudflared_exit_limited"
}
