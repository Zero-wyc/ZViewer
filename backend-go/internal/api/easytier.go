package api

// 桌面壳上报本机 EasyTier 组网状态，供 CLI 一键切到虚拟局域网直连。
//
// 安全边界：请求必须同时满足
//   - 带桌面壳管理令牌（RequireDesktopOrAdmin 里对 desktop token 的判定）；
//   - 确实由桌面壳托管（ZVIEWER_DESKTOP=1）；
//   - 来自本机直连，带反代转发头或公网 Host 的请求一律拒绝。
//
// 上报内容含网络密钥，因此绝不写日志；已注册的 CLI 通过 socket 收到同一份提示，
// App 端则用已登录身份调用 GET /api/easytier/hint 读取（未登录一律 401）。
//
// GET /api/easytier/hint 是给 App 用的只读接口：只要账号或游客已登录就能访问，
// 不加桌面端本机限制，方便经公网隧道读取。网络密钥仅在认证通过后返回，不写日志。

import (
	"encoding/json"
	"net/http"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/easytier"
	"zviewer/backend/internal/httpx"
)

func (s *Server) registerEasytierRoutes(mux *http.ServeMux) {
	mux.HandleFunc("PUT /api/desktop/easytier", s.Auth.RequireDesktopOrAdmin(s.handleDesktopEasytier))
	// 已登录用户（账号或游客）读取 EasyTier 服务信息；勿加本机限制，需支持公网隧道访问。
	mux.HandleFunc("GET /api/easytier/hint", s.Auth.Require(s.handleEasytierHint))
}

// handleEasytierHint 返回当前 EasyTier 组网提示（含网络密钥，仅认证后下发）。
func (s *Server) handleEasytierHint(w http.ResponseWriter, r *http.Request) {
	// Require 中间件已经拦住未登录请求；这里再确认一次，避免路由被误挂到无鉴权位置。
	if claims := auth.ClaimsFrom(r.Context()); claims == nil {
		httpx.Unauthorized(w, "未提供认证令牌")
		return
	}
	if s.Easytier == nil {
		httpx.OK(w, map[string]any{"success": true, "hint": map[string]any{"ready": false, "reason": "服务端未启用 EasyTier 组网"}})
		return
	}
	hint, ok := s.Easytier.Snapshot()
	if !ok {
		httpx.OK(w, map[string]any{"success": true, "hint": map[string]any{"ready": false, "reason": "服务端尚未开启 EasyTier 组网"}})
		return
	}
	peers := hint.Peers
	if peers == nil {
		peers = []string{}
	}
	httpx.OK(w, map[string]any{
		"success": true,
		"hint": map[string]any{
			"ready":         true,
			"networkName":   hint.NetworkName,
			"networkSecret": hint.NetworkSecret,
			"peers":         peers,
			"hostVirtualIP": hint.HostVirtualIP,
			"hostPort":      hint.HostPort,
			"scheme":        hint.Scheme,
			"accessURL":     hint.AccessURL,
			"updatedAt":     hint.UpdatedAt,
		},
	})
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
