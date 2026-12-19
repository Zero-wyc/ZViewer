package ttlcache

import (
	"sync"
	"time"
)

// Cache 是 TTL + 单飞 + 容量淘汰的结果缓存。
//
// 同 key 的并发解析折叠成一次上游请求；失败结果不缓存，错误传播给所有等待者
// 后即从 inflight 移除，下次请求重新执行
type Cache[T any] struct {
	mu       sync.Mutex
	ttlMs    int64
	maxSize  int
	entries  map[string]entry[T]
	order    []string
	inflight map[string]*call[T]
}

type entry[T any] struct {
	value     T
	fetchedAt int64
}

type call[T any] struct {
	done  chan struct{}
	value T
	err   error
}

// New 构造缓存
func New[T any](ttlMs int64, maxSize int) *Cache[T] {
	return &Cache[T]{
		ttlMs:    ttlMs,
		maxSize:  maxSize,
		entries:  make(map[string]entry[T], 32),
		order:    make([]string, 0, 32),
		inflight: make(map[string]*call[T], 8),
	}
}

// Run 命中直接返回；未命中执行 fn 并写入缓存；并发同 key 折叠为一次执行
func (c *Cache[T]) Run(key string, fn func() (T, error)) (T, error) {
	c.mu.Lock()
	if cached, ok := c.entries[key]; ok {
		if time.Now().UnixMilli()-cached.fetchedAt < c.ttlMs {
			c.mu.Unlock()
			return cached.value, nil
		}
		// 过期条目立即移除，避免被下面的容量判断当作有效项
		delete(c.entries, key)
		c.removeOrder(key)
	}
	if pending, ok := c.inflight[key]; ok {
		c.mu.Unlock()
		<-pending.done
		return pending.value, pending.err
	}
	pending := &call[T]{done: make(chan struct{})}
	c.inflight[key] = pending
	c.mu.Unlock()

	value, err := fn()

	c.mu.Lock()
	if err == nil {
		if len(c.entries) >= c.maxSize && len(c.order) > 0 {
			oldest := c.order[0]
			c.order = c.order[1:]
			delete(c.entries, oldest)
		}
		c.entries[key] = entry[T]{value: value, fetchedAt: time.Now().UnixMilli()}
		c.order = append(c.order, key)
	}
	pending.value, pending.err = value, err
	delete(c.inflight, key)
	close(pending.done)
	c.mu.Unlock()

	return value, err
}

// Delete 主动移除一个键，进行中的 inflight 不受影响。//
// 用于拿到结果但结果不可用的场景：调用方判断结果不能用时移除它，下一次请求
// 立即重试，而不是被坏值挡在 TTL 窗口内
func (c *Cache[T]) Delete(key string) {
	c.mu.Lock()
	if _, ok := c.entries[key]; ok {
		delete(c.entries, key)
		c.removeOrder(key)
	}
	c.mu.Unlock()
}

// Clear 清空全部已缓存结果；进行中的 inflight 仍会完成并由调用方各自取用
func (c *Cache[T]) Clear() {
	c.mu.Lock()
	c.entries = make(map[string]entry[T], 32)
	c.order = c.order[:0]
	c.mu.Unlock()
}

// removeOrder 从插入序里摘掉一个键，O(n)，缓存规模 ≤500
func (c *Cache[T]) removeOrder(key string) {
	for index, candidate := range c.order {
		if candidate == key {
			c.order = append(c.order[:index], c.order[index+1:]...)
			return
		}
	}
}

// Get 只读查缓存，命中且未过期才返回。
//
// 用于键要先算出结果才知道取哪个档位的场景：实际档位由降级链决定，只能先 Get
// 请求档位、解析后拿到真实档位再 Set，套不进 Run 的单飞模型
func (c *Cache[T]) Get(key string) (T, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	cached, ok := c.entries[key]
	if !ok {
		var zero T
		return zero, false
	}
	if time.Now().UnixMilli()-cached.fetchedAt >= c.ttlMs {
		delete(c.entries, key)
		c.removeOrder(key)
		var zero T
		return zero, false
	}
	return cached.value, true
}

// Set 写入缓存（同键覆盖并刷新过期时间）
func (c *Cache[T]) Set(key string, value T) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[key]; exists {
		c.removeOrder(key)
	} else if len(c.entries) >= c.maxSize && len(c.order) > 0 {
		oldest := c.order[0]
		c.order = c.order[1:]
		delete(c.entries, oldest)
	}
	c.entries[key] = entry[T]{value: value, fetchedAt: time.Now().UnixMilli()}
	c.order = append(c.order, key)
}
