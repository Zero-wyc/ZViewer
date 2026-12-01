// Package ratelimit 提供进程内的固定窗口限流。
//
// 用于敏感端点的 IP 维度（登录、注册）与用户维度（改密）；状态只在内存，
// 单机部署，状态丢失的后果只是放宽，不会误伤
package ratelimit

import (
	"sync"
	"time"
)

// Limiter 是固定窗口计数器。
//
// 窗口边界处可连续放行两倍 limit：窗口末尾打满，新窗口立即又能打满
type Limiter struct {
	mu      sync.Mutex
	entries map[string]*window
	limit   int
	period  time.Duration
}

type window struct {
	count int
	reset time.Time
}

// New 构造限流器：period 内同一 key 最多 limit 次
func New(limit int, period time.Duration) *Limiter {
	return &Limiter{
		entries: make(map[string]*window),
		limit:   limit,
		period:  period,
	}
}

// Result 是一次判定的结果
type Result struct {
	Allowed bool
	// RetryAfter 仅在 Allowed=false 时有意义，表示距离窗口重置的剩余时长
	RetryAfter time.Duration
	// Remaining 窗口内剩余次数（已扣除本次）
	Remaining int
}

// Allow 记录一次访问并返回是否放行
func (l *Limiter) Allow(key string) Result {
	now := time.Now()

	l.mu.Lock()
	defer l.mu.Unlock()

	// 每次请求全量清理过期窗口，条目量级是活跃客户端数
	l.sweep(now)

	entry, ok := l.entries[key]
	if !ok || now.After(entry.reset) {
		l.entries[key] = &window{count: 1, reset: now.Add(l.period)}
		return Result{Allowed: true, Remaining: l.limit - 1}
	}

	if entry.count >= l.limit {
		return Result{Allowed: false, RetryAfter: entry.reset.Sub(now)}
	}

	entry.count++
	return Result{Allowed: true, Remaining: l.limit - entry.count}
}

// Reset 清除某个 key 的计数（例如登录成功后清掉失败计数）
func (l *Limiter) Reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.entries, key)
}

// sweep 删除已过期的窗口。调用方必须持有锁
func (l *Limiter) sweep(now time.Time) {
	for key, entry := range l.entries {
		if now.After(entry.reset) {
			delete(l.entries, key)
		}
	}
}
