package api

// 桌面壳上报本机 EasyTier 组网状态，供 CLI 一键切到虚拟局域网直连。
//
// 安全边界：请求必须同时满足
//   - 带桌面壳管理令牌（RequireDesktopOrAdmin 里对 desktop token 的判定）；
//   - 确实由桌面壳托管（ZVIEWER_DESKTOP=1）；
//   - 来自本机直连，带反代转发头或公网 Host 的请求一律拒绝。
//
// 上报内容含网络密钥，因此绝不写日志；网页端也没有读取它的公开接口，
// 只有已注册的 CLI 会通过 socket 收到。

import (
	"encoding/json"
	"net/http"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/easytier"
	"zviewer/backend/internal/httpx"
)

func (s *Server) registerEasytierRoutes(mux *http.ServeMux) {
	mux.HandleFunc("PUT /api/desktop/easytier", s.Auth.RequireDesktopOrAdmin(s.handleDesktopEasytier))
}

func (s *Server) handleDesktopEasytier(w http.ResponseWriter, r *http.Request) {
	claims := auth.ClaimsFrom(r.Context())
	// desktopClaims 的固定身份是 Username="desktop"、UserID=0；管理员 JWT 不能代替壳令牌
	if claims == nil || claims.UserID != 0 || claims.Username != "desktop" || !isDesktopManaged() || !requestFromLocalMachine(r) {
		httpx.Fail(w, http.StatusForbidden, "仅桌面客户端本机可以上报组网状态")
		return
	}
	var hint easytier.Hint
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := json.NewDecoder(r.Body).Decode(&hint); err != nil {
		httpx.BadRequest(w, "请求体解析失败")
		return
	}
	if err := s.Easytier.Update(hint); err != nil {
		httpx.BadRequest(w, err.Error())
		return
	}
	if s.RoomSvc != nil {
		s.RoomSvc.PublishEasytierHint()
	}
	httpx.OK(w, map[string]any{"success": true, "ready": hint.Ready})
}
