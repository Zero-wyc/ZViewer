package api

import (
	"log"
	"net/http"
	"strconv"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/bilibili"
	"zviewer/backend/internal/httpx"
)

// registerBilibiliExtraRoutes 挂载弹幕与字幕端点，路径在 /api/stream 下
func (s *Server) registerBilibiliExtraRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/stream/bilibili/danmaku", s.Auth.Require(s.handleBilibiliDanmaku))
	mux.HandleFunc("GET /api/stream/bilibili/ai-subtitle", s.Auth.Require(s.handleBilibiliAISubtitle))
}

// handleBilibiliDanmaku 弹幕；cid 优先，只给 bvid 时查 view 接口补 cid，多 P 取首 P
func (s *Server) handleBilibiliDanmaku(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()

	var cid int64
	if raw := query.Get("cid"); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
			cid = v
		}
	}

	if cid == 0 {
		rawBvid := query.Get("bvid")
		if rawBvid == "" {
			httpx.BadRequest(w, "缺少 cid 或 bvid 参数")
			return
		}
		bvid := bilibili.ExtractBvid(rawBvid)
		if bvid == "" {
			httpx.BadRequest(w, "无法解析 BV 号")
			return
		}
		info, err := s.Bilibili.GetVideoInfo(r.Context(), bvid, s.requestCookie(r))
		if err != nil {
			log.Printf("[bilibili] danmaku video info error: %v", err)
			httpx.Fail(w, http.StatusInternalServerError, err.Error())
			return
		}
		if info == nil || info.Cid == 0 {
			httpx.Fail(w, http.StatusInternalServerError, "获取视频信息失败")
			return
		}
		cid = info.Cid
	}

	if cid <= 0 {
		httpx.BadRequest(w, "缺少 cid 或 bvid 参数")
		return
	}

	items, err := s.Bilibili.GetDanmaku(r.Context(), cid)
	if err != nil {
		log.Printf("[bilibili] danmaku fetch error: %v", err)
		httpx.Fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	httpx.OK(w, map[string]any{"success": true, "danmaku": items})
}

// handleBilibiliAISubtitle AI 字幕；取不到时仍回 200 + success:true + lines:[]，
// 只用 message 说明原因，调用方据此显示「无歌词」而不是重试
func (s *Server) handleBilibiliAISubtitle(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	bvid := query.Get("bvid")
	cid, err := strconv.ParseInt(query.Get("cid"), 10, 64)
	if bvid == "" || err != nil || cid <= 0 {
		httpx.BadRequest(w, "参数无效")
		return
	}

	// 视频时长，单位秒，可选；作为带内校验基准，非法值时用官方时长
	durationSec := 0
	if raw := query.Get("duration"); raw != "" {
		if v, convErr := strconv.ParseFloat(raw, 64); convErr == nil && v > 0 && v < 86400 {
			durationSec = int(v)
		}
	}

	outcome := s.Bilibili.FetchSubtitle(r.Context(), bvid, cid, s.requestCookie(r), durationSec)
	if outcome.OK() {
		httpx.OK(w, map[string]any{
			"success": true,
			"lines":   outcome.Lines,
			"source":  outcome.Source,
		})
		return
	}
	payload := map[string]any{"success": true, "lines": []bilibili.SubtitleLine{}}
	if outcome.Reason != "" {
		payload["message"] = outcome.Reason
	}
	httpx.OK(w, payload)
}

// requestCookie 取当前登录用户的 B站 Cookie，未绑定为空串
func (s *Server) requestCookie(r *http.Request) string {
	claims := auth.ClaimsFrom(r.Context())
	if claims == nil || s.Bilibili == nil || claims.UserID <= 0 {
		return ""
	}
	return s.Bilibili.Creds.GetCookie(r.Context(), strconv.FormatInt(claims.UserID, 10))
}
