package controller

import (
	"errors"
	"testing"
	"time"
)

func TestTunnelCooldownPersistsAndEscalates(t *testing.T) {
	previousBase, previousMax, previousTTL := tunnelCooldownBase, tunnelCooldownMax, tunnelCooldownTTL
	tunnelCooldownBase = 100 * time.Millisecond
	tunnelCooldownMax = time.Second
	tunnelCooldownTTL = time.Hour
	defer func() {
		tunnelCooldownBase, tunnelCooldownMax, tunnelCooldownTTL = previousBase, previousMax, previousTTL
	}()

	c := &Controller{dir: t.TempDir()}
	if err := c.checkTunnelCooldown(); err != nil {
		t.Fatalf("fresh state should not be cooling down: %v", err)
	}
	until := c.recordTunnelRateLimit("429 too many requests")
	if time.Until(until) <= 0 {
		t.Fatal("recorded cooldown is not in the future")
	}
	// 新实例读同一状态目录：模拟重启桌面端后仍然生效。
	restarted := &Controller{dir: c.dir}
	err := restarted.checkTunnelCooldown()
	var cooldown *tunnelCooldownError
	if !errors.As(err, &cooldown) || cooldown.Remaining <= 0 {
		t.Fatalf("cooldown not persisted across restart: %v", err)
	}
	if tunnelFailureCode(err) != tunnelCooldownCode {
		t.Fatalf("cooldown failure code=%q", tunnelFailureCode(err))
	}

	// 第二次连续 429 时长翻倍（封顶由 max 控制）。
	firstSpan := tunnelCooldownBase
	secondUntil := restarted.recordTunnelRateLimit("again")
	if remaining := time.Until(secondUntil); remaining < 2*firstSpan-time.Millisecond || remaining > 2*firstSpan+50*time.Millisecond {
		t.Fatalf("second strike duration=%s, want about %s", remaining, 2*firstSpan)
	}

	restarted.clearTunnelCooldown()
	if err := restarted.checkTunnelCooldown(); err != nil {
		t.Fatalf("clear did not remove cooldown: %v", err)
	}
	record := restarted.loadTunnelCooldown()
	if record.Strikes != 0 {
		t.Fatalf("clear should reset strikes, got %+v", record)
	}
}

func TestExpiredTunnelCooldownAllowsRetry(t *testing.T) {
	previousBase := tunnelCooldownBase
	tunnelCooldownBase = time.Millisecond
	defer func() { tunnelCooldownBase = previousBase }()
	c := &Controller{dir: t.TempDir()}
	c.recordTunnelRateLimit("429")
	time.Sleep(10 * time.Millisecond)
	if err := c.checkTunnelCooldown(); err != nil {
		t.Fatalf("expired cooldown still blocks: %v", err)
	}
}
