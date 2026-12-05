package api

import (
	"net/http"
	"strconv"
	"strings"

	"zviewer/backend/internal/httpx"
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
