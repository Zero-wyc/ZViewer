package cms

import (
	"zviewer/backend/internal/ttlcache"
)

// resolveCache 是 CMS 解析结果缓存的薄封装，实现在 internal/ttlcache
// anisubs 的 /resolve 用同一套 TTL + 单飞 + 容量淘汰语义
type resolveCache[T any] struct {
	cache *ttlcache.Cache[T]
}

func newResolveCache[T any](ttlMs int64, maxSize int) *resolveCache[T] {
	return &resolveCache[T]{cache: ttlcache.New[T](ttlMs, maxSize)}
}

// run 未命中时执行 fn 并写入缓存，并发同 key 折叠为一次执行
func (c *resolveCache[T]) run(key string, fn func() (T, error)) (T, error) {
	return c.cache.Run(key, fn)
}

// delete 移除一个缓存条目，用于「结果不可用、不该驻留」的场景
func (c *resolveCache[T]) delete(key string) {
	c.cache.Delete(key)
}
