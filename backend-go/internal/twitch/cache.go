// 解析结果缓存。
//
// 一次 resolve 是 3-4 个串行上游请求（GQL 批量 + usher 主清单），
// 冷启动实测 550-900ms。但同一个房间反复打开同一影片是常态：房主切清晰度、
// 刷新页面、观众跟随重连，都会再把这条路走一遍。
//
// 缓存只存**成功**结果，TTL 取「令牌到期前 60s」与一个上限的较小值：
// 直播清单每 2s 推进、频道随时可能下播，所以上限很短；录播的令牌有效期
// 通常几小时，上限放宽到分钟级。
package twitch

import (
	"time"
)

const (
	// liveCacheMaxTTL 是直播解析结果的最长缓存时间。
	//
	// 取得很短：清单在推进、频道可能刚下播，缓存只用来吸收「同一秒内
	// 反复点开」这类重复请求，不承担长期复用。
	liveCacheMaxTTL = 30 * time.Second
	// vodCacheMaxTTL 是录播解析结果的最长缓存时间。
	vodCacheMaxTTL = 3 * time.Minute
	// cacheExpiryMargin 是令牌到期前留出的余量，避免播出中途失效。
	cacheExpiryMargin = 60 * time.Second
)

type liveCacheEntry struct {
	result *LiveResolveResult
	expire time.Time
}

type vodCacheEntry struct {
	result *VODResolveResult
	expire time.Time
}

// cacheTTL 计算缓存存活时间：令牌剩余时间扣掉余量，再与上限取小。
func cacheTTL(expiresAt int64, max time.Duration, now time.Time) time.Duration {
	ttl := max
	if expiresAt > 0 {
		remaining := time.Unix(expiresAt, 0).Sub(now) - cacheExpiryMargin
		if remaining < ttl {
			ttl = remaining
		}
	}
	if ttl <= 0 {
		return 0
	}
	return ttl
}

// cachedLive 取可用的直播解析结果副本，过期或无缓存返回 nil。
func (c *Client) cachedLive(login string) *LiveResolveResult {
	now := time.Now()
	c.cacheMu.Lock()
	entry, ok := c.liveCache[login]
	if ok && !now.Before(entry.expire) {
		delete(c.liveCache, login)
		ok = false
	}
	c.cacheMu.Unlock()
	if !ok {
		return nil
	}
	return cloneLiveResult(entry.result)
}

// storeLive 缓存一次成功的直播解析结果。
func (c *Client) storeLive(login string, result *LiveResolveResult) {
	if result == nil || len(result.Qualities) == 0 {
		return
	}
	ttl := cacheTTL(result.ExpiresAt, liveCacheMaxTTL, time.Now())
	if ttl == 0 {
		return
	}
	c.cacheMu.Lock()
	c.liveCache[login] = liveCacheEntry{result: cloneLiveResult(result), expire: time.Now().Add(ttl)}
	c.cacheMu.Unlock()
}

// cachedVOD 取可用的录播解析结果副本。
func (c *Client) cachedVOD(vodID string) *VODResolveResult {
	now := time.Now()
	c.cacheMu.Lock()
	entry, ok := c.vodCache[vodID]
	if ok && !now.Before(entry.expire) {
		delete(c.vodCache, vodID)
		ok = false
	}
	c.cacheMu.Unlock()
	if !ok {
		return nil
	}
	return cloneVODResult(entry.result)
}

// storeVOD 缓存一次成功的录播解析结果。
func (c *Client) storeVOD(vodID string, result *VODResolveResult) {
	if result == nil || len(result.Qualities) == 0 {
		return
	}
	ttl := cacheTTL(result.ExpiresAt, vodCacheMaxTTL, time.Now())
	if ttl == 0 {
		return
	}
	c.cacheMu.Lock()
	c.vodCache[vodID] = vodCacheEntry{result: cloneVODResult(result), expire: time.Now().Add(ttl)}
	c.cacheMu.Unlock()
}

// InvalidateCache 清空解析缓存，供测试与「地址失效」自愈使用。
func (c *Client) InvalidateCache() {
	c.cacheMu.Lock()
	c.liveCache = make(map[string]liveCacheEntry)
	c.vodCache = make(map[string]vodCacheEntry)
	c.cacheMu.Unlock()
}

// cloneLiveResult 浅拷贝一层，避免调用方改动缓存里那份。
func cloneLiveResult(r *LiveResolveResult) *LiveResolveResult {
	if r == nil {
		return nil
	}
	out := *r
	if r.Channel != nil {
		channel := *r.Channel
		out.Channel = &channel
	}
	if r.Qualities != nil {
		out.Qualities = append([]Quality(nil), r.Qualities...)
	}
	return &out
}

// cloneVODResult 浅拷贝一层，避免调用方改动缓存里那份。
func cloneVODResult(r *VODResolveResult) *VODResolveResult {
	if r == nil {
		return nil
	}
	out := *r
	if r.VOD != nil {
		vod := *r.VOD
		out.VOD = &vod
	}
	if r.Qualities != nil {
		out.Qualities = append([]Quality(nil), r.Qualities...)
	}
	return &out
}
