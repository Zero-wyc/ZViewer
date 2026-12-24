package api

import (
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/whip"
)

// OBS 30+ 的 WHIP 推流只在本包下发接入配置（服务器地址 + Bearer 令牌）
//
// 推流媒体不经过 HTTP 端口中转：/whip 端点把 OBS 的 SDP offer 交给内嵌 Piik SFU，
// 观众沿用屏幕共享的 WebRTC 观看链路，因此没有 RTMP 端口与 /live 拉流路径

func (s *Server) registerStreamPushRoutes(mux *http.ServeMux) {
	// WHIP 接入配置，含服务器地址与 Bearer 令牌，必须登录
	mux.HandleFunc("GET /api/stream-push/obs-config/{roomId}", s.Auth.Require(s.handleObsConfig))
}

// whipConfigResponse 是 OBS WHIP 输出需要的字段
type whipConfigResponse struct {
	Success bool `json:"success"`
	// Server 是 WHIP 资源地址：https://<主机>:<端口>/whip/<permit>
	Server string `json:"server"`
	// Token 是 OBS「Bearer Token」里填写的令牌
	Token string `json:"token"`
	// Key 是许可标识（URL 末段），供界面展示与问题排查
	Key string `json:"key"`
}

// handleObsConfig 下发 OBS WHIP 配置
//
// 404 房间不存在、403 非活动房间或无权限、400 非投屏模式或未切到 OBS 推流；缺 streamKey 时补一个再落库
func (s *Server) handleObsConfig(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")

	room, err := s.Rooms.FindByRoomID(r.Context(), roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			httpx.NotFound(w, "房间不存在")
			return
		}
		httpx.InternalError(w, "GET /api/stream-push/obs-config", err)
		return
	}
	if !canControlRoom(auth.ClaimsFrom(r.Context()), room) || room.Status != "active" {
		httpx.Forbidden(w, "仅活动房间的房主或管理员可获取发布配置")
		return
	}
	if room.Mode != "screen-share" {
		httpx.BadRequest(w, "该房间不是投屏模式")
		return
	}
	if room.ShareMethod != "stream-push" {
		httpx.BadRequest(w, "该房间未启用 OBS 推流模式")
		return
	}
	if s.Whip == nil || !s.Whip.Available() {
		httpx.Fail(w, http.StatusServiceUnavailable, "WHIP 推流服务未启用")
		return
	}

	// 缺码或旧 32 位码在这里原子迁移成八位，已有八位码保持稳定
	streamKey := ""
	if room.StreamKey != nil {
		streamKey = *room.StreamKey
	}
	if len(streamKey) != whip.StreamKeyLength {
		streamKey, err = s.Rooms.EnsureStreamKey(r.Context(), roomID, room.OwnerUserID, whip.GenerateStreamKey())
		if errors.Is(err, store.ErrRoomNotFound) {
			httpx.Forbidden(w, "房间已关闭或房主已变更，请重新获取配置")
			return
		}
		if err != nil {
			httpx.InternalError(w, "GET /api/stream-push/obs-config", err)
			return
		}
	}

	permit, err := s.Whip.EnsurePermit(roomID, streamKey)
	if err != nil {
		httpx.Fail(w, http.StatusServiceUnavailable, "WHIP 推流服务未启用")
		return
	}
	if permit.ID != streamKey {
		// 旧码冲突或不合规时管理器换了新许可，落库保持一致，下次仍拿到同一地址
		if err := s.Rooms.SetShareMethod(r.Context(), roomID, "stream-push", &permit.ID); err != nil {
			httpx.InternalError(w, "GET /api/stream-push/obs-config", err)
			return
		}
	}

	serverURL := s.publicScheme(r) + "://" + trustedPublicHost(r) + "/whip/" + url.PathEscape(permit.ID)
	w.Header().Set("Cache-Control", "no-store")
	httpx.OK(w, whipConfigResponse{
		Success: true,
		Server:  serverURL,
		Token:   permit.Token,
		Key:     permit.ID,
	})
}

// publicScheme 决定下发给 OBS 的 WHIP 地址协议：直连 TLS 优先，其次受信反代的 X-Forwarded-Proto
func (s *Server) publicScheme(r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	if trustedProxy(r) {
		proto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
		if idx := strings.Index(proto, ","); idx >= 0 {
			proto = strings.TrimSpace(proto[:idx])
		}
		if strings.EqualFold(proto, "https") {
			return "https"
		}
	}
	if s.Cfg != nil && s.Cfg.UseTLS {
		return "https"
	}
	return "http"
}

// trustedProxy 判断请求是否来自显式配置的代理网段（TRUSTED_PROXY_CIDRS）
func trustedProxy(r *http.Request) bool {
	remote, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(remote)
	for _, raw := range strings.Split(os.Getenv("TRUSTED_PROXY_CIDRS"), ",") {
		_, cidr, err := net.ParseCIDR(strings.TrimSpace(raw))
		if err == nil && cidr.Contains(ip) {
			return true
		}
	}
	return false
}

// trustedPublicHost 返回对外主机名（含端口），仅受信反代才采信 X-Forwarded-Host
func trustedPublicHost(r *http.Request) string {
	if !trustedProxy(r) {
		return r.Host
	}
	forwarded := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
	if forwarded == "" || strings.ContainsAny(forwarded, ",/\\@?# \r\n\t") {
		return r.Host
	}
	u, err := url.Parse("http://" + forwarded)
	if err != nil || u.Hostname() == "" {
		return r.Host
	}
	return forwarded
}
