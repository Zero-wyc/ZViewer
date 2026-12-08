package api

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/proxy"
	"zviewer/backend/internal/twitch"
)

// Twitch 频道搜索与往期直播列表。
//
// 与 B站 的 /api/stream/bilibili/search 对齐：都是给「添加影片」的搜索弹窗
// 用，鉴权同 Auth.Require（登录用户即可，不需要房主权限——真正入库时才校验）。

// handleTwitchSearch 搜索频道/主播，包含未开播的频道。
func (s *Server) handleTwitchSearch(w http.ResponseWriter, r *http.Request) {
	if s.Twitch == nil {
		httpx.FailWithCode(w, http.StatusServiceUnavailable, "Twitch 解析未启用", "TWITCH_DISABLED")
		return
	}

	query := strings.TrimSpace(r.URL.Query().Get("query"))
	if query == "" {
		httpx.BadRequest(w, "缺少搜索关键词")
		return
	}

	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}

	channels, err := s.Twitch.SearchChannels(r.Context(), query, limit)
	if err != nil {
		code, message := twitch.NormalizeResolveError(err)
		httpx.FailWithCode(w, http.StatusBadGateway, message, code)
		return
	}

	items := make([]map[string]any, 0, len(channels))
	for _, ch := range channels {
		items = append(items, map[string]any{
			"login":       ch.Login,
			"displayName": ch.DisplayName,
			"avatar":      ch.Avatar,
			"description": ch.Description,
			"live":        ch.Live,
			"title":       strings.TrimSpace(ch.Title),
			"game":        ch.Game,
			"viewers":     ch.Viewers,
			"preview":     ch.Preview,
			"startedAt":   ch.StartedAt,
			"url":         twitch.LiveURL(ch.Login),
		})
	}
	httpx.JSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"channels": items,
	})
}

// handleTwitchVODs 列出某个频道的往期直播。
//
// 参数 login 既接受裸频道名，也接受频道链接（复用 ExtractLogin）。
func (s *Server) handleTwitchVODs(w http.ResponseWriter, r *http.Request) {
	if s.Twitch == nil {
		httpx.FailWithCode(w, http.StatusServiceUnavailable, "Twitch 解析未启用", "TWITCH_DISABLED")
		return
	}

	raw := strings.TrimSpace(r.URL.Query().Get("login"))
	if raw == "" {
		httpx.BadRequest(w, "缺少频道名")
		return
	}
	login := twitch.ExtractLogin(raw)
	if login == "" {
		httpx.BadRequest(w, "无法识别 Twitch 频道")
		return
	}

	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			limit = n
		}
	}

	vods, err := s.Twitch.ListVODs(r.Context(), login, limit)
	if err != nil {
		code, message := twitch.NormalizeResolveError(err)
		httpx.FailWithCode(w, http.StatusBadGateway, message, code)
		return
	}

	items := make([]map[string]any, 0, len(vods))
	for _, v := range vods {
		items = append(items, map[string]any{
			"id":            v.ID,
			"title":         v.Title,
			"lengthSeconds": v.LengthSeconds,
			"thumbnail":     v.Thumbnail,
			"createdAt":     v.CreatedAt,
			"views":         v.Views,
			"game":          v.Game,
			"url":           twitch.VODURL(v.ID),
		})
	}
	httpx.JSON(w, http.StatusOK, map[string]any{
		"success": true,
		"login":   login,
		"vods":    items,
	})
}

// twitchVODManifestTTL 是点播清单与首片在代理层的缓存时长。
//
// 与 twitch 包的录播解析缓存（3 分钟）对齐：这段时间内重新点播放会命中
// 解析缓存、并重新刷新这里的 prime，所以实际有效期会跟着续。超过 3 分钟
// 没动静就自然过期，避免把「刚下播、清单还在增长」的录播喂成旧版本。
const twitchVODManifestTTL = 3 * time.Minute

// primeVODManifests 把解析阶段已拿到的清单交给代理缓存，并预热起播档的子清单与首片。
//
// 起播是三跳串行：主清单（usher）→ 子清单（CloudFront）→ 首分片，
// 前两跳各要付一次 DoH + TLS + 上游往返，最后一跳是 1MB 级的实际下载
// （链路拥挤时 5~6s）。主清单在 ResolveVOD 里为了解析清晰度已经完整读过，
// 直接复用；子清单与首片按起播档位在后台预取。
//
// 必须在返回响应前调用：预热登记的 inflight 是同步的，播放请求随后到达
// 才能搭车，而不是另起一条下载。
func primeVODManifests(result *twitch.VODResolveResult) {
	if result == nil || result.VideoURL == "" || result.Manifest == "" {
		return
	}
	proxy.PrimeManifest(result.VideoURL, []byte(result.Manifest), twitchVODManifestTTL)
	if warm := pickWarmPlaylist(result.Manifest); warm != "" {
		proxy.StartWarmVODChain(warm, twitchVODManifestTTL)
	}
}

// pickWarmPlaylist 从主清单里挑出与前端起播档位对应的子清单地址。
//
// 前端点播起播的带宽估值是 900kbps（见 hls-engine 的 buildHlsConfig），
// 落在 360p（709kbps）这一档：首片 1.1MB，约 1.3s 出画面，随后 ABR 按实测
// 带宽升到 480p/720p。预热必须挑同一档，否则播放器请求的仍是未缓存的地址。
func pickWarmPlaylist(master string) string {
	var (
		fallbackURL string
		fallbackBW  int64
		pendingBW   int64
		pendingRes  string
	)
	for _, raw := range strings.Split(master, "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "#EXT-X-STREAM-INF:") {
			pendingBW = parseStreamInfInt(line, "BANDWIDTH")
			pendingRes = parseStreamInfValue(line, "RESOLUTION")
			continue
		}
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// line 是当前 STREAM-INF 对应的子清单地址
		if pendingRes == "640x360" {
			return line
		}
		if pendingBW > 0 && (fallbackURL == "" || pendingBW < fallbackBW) {
			fallbackURL, fallbackBW = line, pendingBW
		}
		pendingBW, pendingRes = 0, ""
	}
	return fallbackURL
}

// parseStreamInfInt 取 STREAM-INF 属性里的整数值。
func parseStreamInfInt(line, key string) int64 {
	value := parseStreamInfValue(line, key)
	if value == "" {
		return 0
	}
	n, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0
	}
	return n
}

// parseStreamInfValue 取 STREAM-INF 属性值（不带引号）。
func parseStreamInfValue(line, key string) string {
	needle := key + "="
	idx := strings.Index(line, needle)
	if idx < 0 {
		return ""
	}
	rest := line[idx+len(needle):]
	if end := strings.IndexByte(rest, ','); end >= 0 {
		rest = rest[:end]
	}
	return strings.Trim(rest, `"`)
}

// twitchVODPayload 把录播解析结果摊平成前端可直接消费的结构。
//
// 字段名与直播响应保持一致，额外带 isVod / vodId / duration：前端据此
// 把播放器切到点播模式（进度条 + 总时长），而不是直播的「跟随最新」。
func twitchVODPayload(result *twitch.VODResolveResult) map[string]any {
	vod := result.VOD
	qualities := result.Qualities
	if qualities == nil {
		qualities = []twitch.Quality{}
	}
	return map[string]any{
		"login":       vod.OwnerLogin,
		"displayName": vod.OwnerName,
		"uid":         0,
		"title":       vod.Title,
		"uname":       vod.OwnerName,
		"avatar":      vod.OwnerAvatar,
		"cover":       vod.Thumbnail,
		"game":        vod.Game,
		"liveStatus":  0,
		"isVod":       true,
		"vodId":       vod.ID,
		"duration":    vod.LengthSeconds,
		"createdAt":   vod.CreatedAt,
		"views":       vod.Views,
		"format":      "hls",
		"protocol":    "hls",
		"codec":       "avc",
		"videoUrl":    result.VideoURL,
		"qualities":   qualities,
		"expiresAt":   result.ExpiresAt,
		"resolvedUrl": twitch.VODURL(vod.ID),
	}
}
