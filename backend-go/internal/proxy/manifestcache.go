// Twitch 点播清单与首片的进程内短缓存。
//
// 起播时的请求是严格串行的：主清单（usher）→ 子清单（CloudFront）→ 首分片。
// 前两步各自只有几 KB~45KB，却都要重新 DoH 解析、TLS 握手、上游往返
// （实测 0.4~1.9s）；首片是 1MB 级下载（实测 0.8~6s，取决于链路拥挤程度）。
//
// 这里做两件事：
//  1. 解析录播时顺手把主清单塞进缓存（ResolveVOD 本来就读过），并按起播
//     档位在后台预取子清单与首片；
//  2. 播放器请求到达时先查缓存，命中就直接回；没命中但已有同 URL 的预热
//     在跑，就搭车等它，避免两条请求抢同一条出口。
//
// 只对**点播**生效：直播子清单每几秒滚动，缓存会喂旧窗口，表现为「播几秒
// 就停、延迟越积越大」。判据见 IsVODManifest。
package proxy

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/netproxy"
)

const (
	// manifestCacheMaxEntries 控制驻留条数：单条 45KB 左右，
	// 256 条约十几 MB，够覆盖多数房间的起播，也不至于无限增长。
	manifestCacheMaxEntries = 256
	// manifestPrimeTimeout 是单个清单预热请求的上限。
	manifestPrimeTimeout = 8 * time.Second

	// segmentCacheMaxBytes / segmentCacheMaxEntries 限制首片缓存规模。
	segmentCacheMaxBytes   = 48 << 20
	segmentCacheMaxEntries = 16
	// segmentPrimeTimeout 是首片预热的上限。
	segmentPrimeTimeout = 25 * time.Second

	browserUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

type cacheEntry struct {
	body   []byte
	ctype  string
	status int
	expire time.Time
}

var (
	cacheMu         sync.Mutex
	manifestEntries = make(map[string]cacheEntry)
	segmentEntries  = make(map[string]cacheEntry)
	segmentBytes    int64

	// inflight 记录「正在预热的 URL」，让同时到达的播放请求搭车。
	//
	// 用户在添加影片后一两秒就点播放很常见，这时预热才下了一半。没有这张
	// 表，代理会另起一条下载，两条抢同一条出口，起播反而更慢。
	inflight sync.Map
)

// flight 是一次进行中的预热。done 关闭即代表「下载已结束（成功或失败）」，
// 结果统一从缓存读，省得在两处维护同一份状态。
type flight struct {
	done chan struct{}
}

// IsVODManifest 判断 url 是否是 Twitch 点播清单（主清单或子清单）。
//
// 两种形态：
//   - usher 主清单      https://usher.ttvnw.net/vod/<id>.m3u8
//   - CloudFront 子清单 .../index-dvr.m3u8（直播是 index.m3u8）
func IsVODManifest(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || !netproxy.IsTwitchMediaHost(u.Hostname()) {
		return false
	}
	path := strings.ToLower(u.Path)
	if !strings.HasSuffix(path, ".m3u8") {
		return false
	}
	return strings.Contains(path, "/vod/") || strings.HasSuffix(path, "-dvr.m3u8")
}

func cacheGet(entries map[string]cacheEntry, raw string, countBytes bool) (cacheEntry, bool) {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	entry, ok := entries[raw]
	if !ok {
		return cacheEntry{}, false
	}
	if time.Now().After(entry.expire) {
		if countBytes {
			segmentBytes -= int64(len(entry.body))
		}
		delete(entries, raw)
		return cacheEntry{}, false
	}
	return entry, true
}

func manifestCacheGet(raw string) (cacheEntry, bool) {
	return cacheGet(manifestEntries, raw, false)
}

func segmentCacheGet(raw string) (cacheEntry, bool) {
	return cacheGet(segmentEntries, raw, true)
}

func manifestCachePut(raw string, entry cacheEntry) {
	if entry.status != http.StatusOK || len(entry.body) == 0 {
		return
	}
	cacheMu.Lock()
	defer cacheMu.Unlock()
	if len(manifestEntries) >= manifestCacheMaxEntries {
		// 先清过期的；仍然超限就整体清空——清单随时可以重新抓，
		// 不值得为淘汰策略引入 LRU 的复杂度。
		now := time.Now()
		for key, value := range manifestEntries {
			if now.After(value.expire) {
				delete(manifestEntries, key)
			}
		}
		if len(manifestEntries) >= manifestCacheMaxEntries {
			manifestEntries = make(map[string]cacheEntry)
		}
	}
	manifestEntries[raw] = entry
}

func segmentCachePut(raw string, entry cacheEntry) {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	now := time.Now()
	for key, value := range segmentEntries {
		if now.After(value.expire) {
			segmentBytes -= int64(len(value.body))
			delete(segmentEntries, key)
		}
	}
	for len(segmentEntries) >= segmentCacheMaxEntries ||
		segmentBytes+int64(len(entry.body)) > segmentCacheMaxBytes {
		if len(segmentEntries) == 0 {
			break
		}
		// map 无序，淘汰任意一条即可：这些条目都只在几分钟内有意义
		for key, value := range segmentEntries {
			segmentBytes -= int64(len(value.body))
			delete(segmentEntries, key)
			break
		}
	}
	if previous, ok := segmentEntries[raw]; ok {
		segmentBytes -= int64(len(previous.body))
	}
	segmentEntries[raw] = entry
	segmentBytes += int64(len(entry.body))
}

// PrimeManifest 把解析阶段已经拿到的清单塞进缓存。
//
// 房主添加录播时 ResolveVOD 已经下载过主清单（用于解析清晰度列表），
// 观众点播放时播放器会再请求一次同一个 URL。这里复用那份内容，
// 省掉一次完整的上游往返。
func PrimeManifest(raw string, body []byte, ttl time.Duration) {
	if len(body) == 0 || !IsVODManifest(raw) {
		return
	}
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	manifestCachePut(raw, cacheEntry{
		body:   body,
		ctype:  "application/vnd.apple.mpegurl; charset=utf-8",
		status: http.StatusOK,
		expire: time.Now().Add(ttl),
	})
}

// StartWarmVODChain 在后台预热「子清单 + 首片」。
//
// 必须在解析接口返回前调用：inflight 的注册是同步的，这样即使用户在
// 一两秒内点播放，播放请求也能搭上这趟车，而不是另起一条下载。
//
// 下载失败静默——预热只是加速，不该影响任何用户可见的流程。
func StartWarmVODChain(playlistURL string, ttl time.Duration) {
	if !IsVODManifest(playlistURL) {
		return
	}
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	startFlight(playlistURL, func() {
		body, ok := downloadManifest(playlistURL, ttl)
		if !ok {
			return
		}
		if first := firstSegmentURL(body, playlistURL); first != "" {
			startFlight(first, func() {
				downloadSegment(first, ttl)
			})
		}
	})
}

// startFlight 同步登记一次预热并异步执行 work。
//
// 同一个 URL 已经在预热时直接返回（由先来的那次负责），这样调用方可以
// 在解析接口返回前“占位”，用户请求随后到达一定能看到 inflight。
func startFlight(raw string, work func()) {
	item := &flight{done: make(chan struct{})}
	if _, loaded := inflight.LoadOrStore(raw, item); loaded {
		return
	}
	go func() {
		finished := false
		defer func() {
			// work 里若发生 panic，也要让等待者醒过来
			if !finished {
				inflight.Delete(raw)
				close(item.done)
			}
		}()
		work()
		inflight.Delete(raw)
		finished = true
		close(item.done)
	}()
}

func downloadManifest(raw string, ttl time.Duration) ([]byte, bool) {
	if entry, ok := manifestCacheGet(raw); ok {
		return entry.body, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), manifestPrimeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return nil, false
	}
	req.Header.Set("User-Agent", browserUserAgent)
	resp, err := twitchCDNClient.Do(req)
	if err != nil {
		return nil, false
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil || len(body) == 0 {
		return nil, false
	}
	netproxy.CollectCDNHosts(string(body))
	manifestCachePut(raw, cacheEntry{
		body:   body,
		ctype:  "application/vnd.apple.mpegurl; charset=utf-8",
		status: resp.StatusCode,
		expire: time.Now().Add(ttl),
	})
	return body, resp.StatusCode == http.StatusOK
}

func downloadSegment(raw string, ttl time.Duration) bool {
	if _, ok := segmentCacheGet(raw); ok {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), segmentPrimeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return false
	}
	req.Header.Set("User-Agent", browserUserAgent)
	resp, err := twitchCDNClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	// 首片按 8MB 截断：再大也只是浪费内存，命中不了的请求自然回源
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil || len(body) == 0 || resp.StatusCode != http.StatusOK {
		return false
	}
	segmentCachePut(raw, cacheEntry{
		body:   body,
		ctype:  "video/mp2t",
		status: http.StatusOK,
		expire: time.Now().Add(ttl),
	})
	return true
}

// firstSegmentURL 取子清单里的第一个分片绝对地址。
//
// 分片是相对路径（0.ts），必须按子清单自身的 URL 解析，否则拼出来的地址
// 会和播放器请求的不一致，缓存永远命不中。
func firstSegmentURL(playlist []byte, playlistURL string) string {
	base, err := url.Parse(playlistURL)
	if err != nil {
		return ""
	}
	for _, rawLine := range strings.Split(string(playlist), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		ref, err := url.Parse(line)
		if err != nil {
			return ""
		}
		return base.ResolveReference(ref).String()
	}
	return ""
}

// awaitInflight 等待同一个 URL 的预热结束，最多等到超时。
func awaitInflight(ctx context.Context, raw string, timeout time.Duration) bool {
	value, ok := inflight.Load(raw)
	if !ok {
		return false
	}
	item := value.(*flight)
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	select {
	case <-item.done:
		return true
	case <-waitCtx.Done():
		return false
	}
}

// AwaitInflightManifest 等待一个正在预热的子清单。
func AwaitInflightManifest(ctx context.Context, raw string, timeout time.Duration) bool {
	if !awaitInflight(ctx, raw, timeout) {
		return false
	}
	_, hit := manifestCacheGet(raw)
	return hit
}

// AwaitInflightSegment 等待一个正在预热的首片。
func AwaitInflightSegment(ctx context.Context, raw string, timeout time.Duration) bool {
	if !awaitInflight(ctx, raw, timeout) {
		return false
	}
	_, hit := segmentCacheGet(raw)
	return hit
}

// writeCachedManifest 把缓存命中的清单直接写回客户端。
//
// 响应头与上游分支保持一致：浏览器侧仍声明 no-store——服务端缓存有 TTL，
// 但清单内容对播放器必须每次都是「刚拿到的」，否则切档/重试会读到旧数据。
func writeCachedManifest(w http.ResponseWriter, r *http.Request, entry cacheEntry, opts HTTPOptions) {
	h := w.Header()
	if opts.CORS == CORSWildcard {
		SetWildcardCORS(w)
	}
	contentType := entry.ctype
	if contentType == "" {
		contentType = opts.DefaultContentType
	}
	h.Set("Content-Type", contentType)
	h.Set("Cache-Control", "private, no-store, no-transform")
	h.Set("Content-Length", strconv.Itoa(len(entry.body)))
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(entry.status)
	if r.Method != http.MethodHead {
		_, _ = w.Write(entry.body)
	}
}

// writeCachedSegment 把命中的首片写回客户端。
func writeCachedSegment(w http.ResponseWriter, r *http.Request, entry cacheEntry, opts HTTPOptions) {
	h := w.Header()
	if opts.CORS == CORSWildcard {
		SetWildcardCORS(w)
	}
	contentType := entry.ctype
	if contentType == "" {
		contentType = opts.DefaultContentType
	}
	h.Set("Content-Type", contentType)
	// 与正常分片分支一致：浏览器可以缓存，方便回拖与重试
	h.Set("Cache-Control", "private, max-age=300")
	h.Set("Content-Length", strconv.Itoa(len(entry.body)))
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(entry.body)
	}
}
