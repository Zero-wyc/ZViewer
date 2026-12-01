package api

import (
	"net/http"

	"zviewer/backend/internal/httpx"
)

// registerVoiceRoutes 挂载 /api/voice；语音走自建 SFU，凭证签发、禁言、踢人都在房间连接的 voice 事件里完成
func (s *Server) registerVoiceRoutes(mux *http.ServeMux) {
	// 状态端点不鉴权：游客也要能判断语音入口是否可点
	mux.HandleFunc("GET /api/voice/status", s.handleVoiceStatus)
}

// handleVoiceStatus 报告语音是否可用及链路，backend 只有 piik、sfu 两个取值
//
// piik 的信令与媒体都由 Piik 的 /signal 承载，sfu 是 socket.io + 服务端 SFU；
// 前端按这个值选实现，不做运行时探测
func (s *Server) handleVoiceStatus(w http.ResponseWriter, _ *http.Request) {
	backend := "sfu"
	// Piik 的语音是客户端之间的 P2P，没有服务端媒体面
	if s.PiikShare != nil {
		backend = "piik"
	}
	available := s.PiikShare != nil || (s.VoiceRTC != nil && s.VoiceRTC.Available())
	httpx.OK(w, map[string]any{
		"success":   true,
		"available": available,
		"backend":   backend,
	})
}
