package api

import (
	"net/http"
	"strings"

	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/twitch"
)

// handleResolveTwitchLive 解析 Twitch 取流地址。
//
// 同一个端点同时服务两种内容，靠 URL 形态区分：
//   - twitch.tv/<login>          直播（usher /api/channel/hls/<login>.m3u8）
//   - twitch.tv/videos/<vodID>   往期直播（usher /vod/<vodID>.m3u8）
//
// 与 B站 直播端点（handleResolveBilibiliLive）对称：返回 JSON 而不是 NDJSON，
// 因为只有「频道信息 + 令牌 + 主清单」三步，没有可展示的长流程。
//
// 响应里的 videoUrl 是 usher 主清单地址（带 sig/token 签名），它的 CORS
// 只回显 https://www.twitch.tv——浏览器跨域必败，播放必须经服务器代理
// 或本地 CLI（前端 url-proxy 按格式自动包装）。
func (s *Server) handleResolveTwitchLive(w http.ResponseWriter, r *http.Request) {
	if s.Twitch == nil {
		httpx.FailWithCode(w, http.StatusServiceUnavailable, "Twitch 解析未启用", "TWITCH_DISABLED")
		return
	}

	query := r.URL.Query()
	rawURL := query.Get("url")
	if rawURL == "" {
		httpx.BadRequest(w, "缺少直播间链接")
		return
	}

	// 观众端播放时带 movieId：校验影片归属，与点播/ B站 直播同一套权限语义。
	var sharedMovie *store.Movie
	if _, supplied := query["movieId"]; supplied {
		var ok bool
		sharedMovie, ok = s.requireMovieReadAccess(w, r)
		if !ok {
			return
		}
	}

	// 往期直播：独立链路，不看开播状态
	if vodID := twitch.ExtractVOD(rawURL); vodID != "" {
		if sharedMovie != nil && !twitchVODMatches(sharedMovie, vodID) {
			httpx.FailWithCode(w, http.StatusBadRequest, "请求资源不属于当前影片", "MOVIE_RESOURCE_MISMATCH")
			return
		}
		result, err := s.Twitch.ResolveVOD(r.Context(), vodID)
		if err != nil {
			code, message := twitch.NormalizeResolveError(err)
			httpx.FailWithCode(w, http.StatusBadGateway, message, code)
			return
		}
		payload := twitchVODPayload(result)
		payload["success"] = true
		// 解析时已读过主清单，顺手写进代理缓存并预取起播档子清单：
		// 观众点播放时这两跳都能直接命中（省 1.5~2.5s）
		primeVODManifests(result)
		httpx.JSON(w, http.StatusOK, payload)
		return
	}

	login := twitch.ExtractLogin(rawURL)
	if login == "" {
		httpx.BadRequest(w, "无法解析 Twitch 直播间链接")
		return
	}
	if sharedMovie != nil && !twitchMovieMatches(sharedMovie, login) {
		httpx.FailWithCode(w, http.StatusBadRequest, "请求资源不属于当前影片", "MOVIE_RESOURCE_MISMATCH")
		return
	}

	result, err := s.Twitch.ResolveLive(r.Context(), login)
	if err != nil {
		code, message := twitch.NormalizeResolveError(err)
		// 未开播/地区受限属于「解析成功但不可播」，把频道信息一并带回，
		// 前端才能在卡片上显示「XX 未开播」而不是一个光秃秃的错误。
		if result != nil && result.Channel != nil {
			payload := twitchPayload(result)
			payload["success"] = false
			payload["code"] = code
			payload["message"] = message
			httpx.JSON(w, http.StatusOK, payload)
			return
		}
		httpx.FailWithCode(w, http.StatusBadGateway, message, code)
		return
	}

	payload := twitchPayload(result)
	payload["success"] = true
	if !result.Channel.Live {
		payload["message"] = "主播当前未开播"
	}
	httpx.JSON(w, http.StatusOK, payload)
}

// twitchPayload 把解析结果摊平成前端可直接消费的结构。
//
// 字段名刻意与 B站 直播响应对齐（title/uname/cover/liveStatus/online/format/
// videoUrl/qualities/expiresAt），前端可以复用同一套直播卡片与播放逻辑。
func twitchPayload(result *twitch.LiveResolveResult) map[string]any {
	channel := result.Channel
	liveStatus := 0
	if channel.Live {
		liveStatus = 1
	}
	qualities := result.Qualities
	if qualities == nil {
		qualities = []twitch.Quality{}
	}
	return map[string]any{
		"login":       channel.Login,
		"displayName": channel.DisplayName,
		"uid":         0,
		"title":       strings.TrimSpace(channel.Title),
		"uname":       channel.DisplayName,
		"avatar":      channel.Avatar,
		"cover":       channel.Preview,
		"game":        channel.Game,
		"liveStatus":  liveStatus,
		"liveTime":    channel.StartedAt,
		"online":      channel.Viewers,
		"format":      result.Format,
		"protocol":    "hls",
		"codec":       "avc",
		"videoUrl":    result.VideoURL,
		"qualities":   qualities,
		"expiresAt":   result.ExpiresAt,
		"resolvedUrl": twitch.LiveURL(channel.Login),
	}
}

// twitchMovieMatches 校验直播间是否就是该影片记录的频道。
func twitchMovieMatches(movie *store.Movie, login string) bool {
	if movie.Source == nil || *movie.Source != "twitch" {
		return false
	}
	stored := twitch.ExtractLogin(movie.URL)
	return stored != "" && strings.EqualFold(stored, login)
}

// twitchVODMatches 校验录播是否就是该影片记录的往期直播。
func twitchVODMatches(movie *store.Movie, vodID string) bool {
	if movie.Source == nil || *movie.Source != "twitch" {
		return false
	}
	return twitch.ExtractVOD(movie.URL) == vodID
}
