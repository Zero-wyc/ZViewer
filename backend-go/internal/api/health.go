package api

import (
	"net/http"
	"time"

	"zviewer/backend/internal/httpx"
)

// handleHealth 健康检查；startedAt 是毫秒时间戳（数字），前端据此判断后端是否重启过
func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	httpx.OK(w, map[string]any{
		"status":       "ok",
		"timestamp":    time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		"startedAt":    s.Cfg.StartedAt.UnixMilli(),
		"restartCount": s.Cfg.RestartCount,
	})
}
