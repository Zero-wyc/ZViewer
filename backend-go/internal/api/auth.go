package api

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"regexp"
	"strings"

	"golang.org/x/crypto/bcrypt"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/store"
)

// usernamePattern 用户名 2-24 位，中文、字母、数字、下划线、连字符、空格
// 用 \p{Han} 而非 \u4e00-\u9fa5：Go 正则不支持 \u 区间写法，且 \p{Han} 含扩展区汉字
var usernamePattern = regexp.MustCompile(`^[\p{Han}A-Za-z0-9_\- ]{2,24}$`)

func (s *Server) registerAuthRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	mux.HandleFunc("POST /api/auth/register", s.handleRegister)
	mux.HandleFunc("POST /api/auth/guest", s.handleGuest)
	mux.HandleFunc("POST /api/auth/refresh", s.handleRefresh)
	mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	mux.HandleFunc("GET /api/auth/registration-mode", s.handleRegistrationMode)
	mux.HandleFunc("GET /api/auth/public-settings", s.handlePublicSettings)
	mux.HandleFunc("GET /api/auth/me", s.Auth.Require(s.handleMe))
}

// credentialsRequest 是登录、注册的请求体
type credentialsRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// userView 是用户对外视图；avatar 为 nil 时序列化成 JSON null，前端靠它区分默认头像，不能加 omitempty
type userView struct {
	ID       int64   `json:"id"`
	Username string  `json:"username"`
	Role     string  `json:"role"`
	Status   string  `json:"status"`
	Avatar   *string `json:"avatar"`
}

func toUserView(u *store.User) userView {
	return userView{ID: u.ID, Username: u.Username, Role: u.Role, Status: u.Status, Avatar: u.Avatar}
}

func guestUserView() userView {
	return userView{ID: 0, Username: "guest", Role: auth.RoleGuest, Status: auth.StatusActive, Avatar: nil}
}

// handleLogin 登录；root 仍用默认密码 root 时返回 mustChangePassword，前端据此弹强提示
func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req credentialsRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.BadRequest(w, "用户名或密码格式不正确")
		return
	}
	username := strings.TrimSpace(req.Username)
	if username == "" || req.Password == "" {
		httpx.BadRequest(w, "用户名或密码格式不正确")
		return
	}

	user, err := s.Users.FindByUsername(r.Context(), username)
	if err != nil || bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(req.Password)) != nil {
		s.writeAudit(r.Context(), store.AuditEntry{
			ActorUsername: username,
			Action:        "login_failed",
			IP:            clientIP(r),
			Success:       false,
			Detail:        "用户名或密码错误",
		})
		httpx.Unauthorized(w, "用户名或密码错误")
		return
	}
	if user.Status == auth.StatusPending {
		httpx.Forbidden(w, "账号正在审核中，请稍后再试")
		return
	}

	tokens, err := s.Tokens.Generate(user.ID, user.Role, user.Username)
	if err != nil {
		httpx.InternalError(w, "login", err)
		return
	}
	auth.SetAuthCookies(w, r, tokens)

	s.writeAudit(r.Context(), store.AuditEntry{
		ActorUserID:   &user.ID,
		ActorUsername: user.Username,
		ActorRole:     user.Role,
		Action:        "login",
		IP:            clientIP(r),
		Success:       true,
	})

	payload := map[string]any{
		"success":      true,
		"accessToken":  tokens.AccessToken,
		"refreshToken": tokens.RefreshToken,
		"user":         toUserView(user),
	}
	if user.Role == auth.RoleRoot && bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte("root")) == nil {
		payload["mustChangePassword"] = true
	}
	httpx.OK(w, payload)
}

// handleRegister 注册，按 registrationMode 决定是否需要审核
func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	var req credentialsRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.BadRequest(w, "用户名需 2-24 位（中文/字母/数字/下划线/连字符/空格），密码至少 4 位")
		return
	}
	username := strings.TrimSpace(req.Username)
	if username == "" || !usernamePattern.MatchString(username) || len(req.Password) < 4 {
		httpx.BadRequest(w, "用户名需 2-24 位（中文/字母/数字/下划线/连字符/空格），密码至少 4 位")
		return
	}

	settings, err := s.Settings.Get(r.Context())
	if err != nil {
		httpx.InternalError(w, "register", err)
		return
	}
	if settings.RegistrationMode == "closed" {
		httpx.Forbidden(w, "注册已关闭")
		return
	}

	if _, err := s.Users.FindByUsername(r.Context(), username); err == nil {
		httpx.Fail(w, http.StatusConflict, "用户名已存在")
		return
	} else if !errors.Is(err, store.ErrUserNotFound) {
		httpx.InternalError(w, "register", err)
		return
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(req.Password), bcrypt.DefaultCost)
	if err != nil {
		httpx.InternalError(w, "register", err)
		return
	}

	isOpen := settings.RegistrationMode == "open"
	status := auth.StatusPending
	if isOpen {
		status = auth.StatusActive
	}
	user, err := s.Users.Create(r.Context(), username, string(hash), auth.RoleUser, status)
	if err != nil {
		httpx.InternalError(w, "register", err)
		return
	}

	if isOpen {
		tokens, err := s.Tokens.Generate(user.ID, user.Role, user.Username)
		if err != nil {
			httpx.InternalError(w, "register", err)
			return
		}
		auth.SetAuthCookies(w, r, tokens)
	}

	message := "注册成功，请等待管理员审核通过后再登录"
	if isOpen {
		message = "注册成功"
	}
	httpx.JSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"message": message,
		"user":    toUserView(user),
	})
}

// handleGuest 签发游客令牌，无需凭证，access 只有 1 小时
func (s *Server) handleGuest(w http.ResponseWriter, r *http.Request) {
	tokens, err := s.Tokens.GenerateGuest("")
	if err != nil {
		httpx.InternalError(w, "guest", err)
		return
	}
	auth.SetAuthCookies(w, r, tokens)
	httpx.OK(w, map[string]any{
		"success":      true,
		"accessToken":  tokens.AccessToken,
		"refreshToken": tokens.RefreshToken,
		"user":         guestUserView(),
	})
}

// refreshRequest 兼容把 refreshToken 放在 body 里的客户端
type refreshRequest struct {
	RefreshToken string `json:"refreshToken"`
}

// handleRefresh 续签 access token（refresh 不轮换）
func (s *Server) handleRefresh(w http.ResponseWriter, r *http.Request) {
	// 候选令牌含 cookie 与 body，不能只看 cookie：HTTP 场景后端不写 cookie，
	// 浏览器里残留的失效 cookie 会盖掉 body 里的新令牌，客户端一直拿 403
	candidates := auth.RefreshTokenCandidates(r)
	var req refreshRequest
	// body 解析失败不算错误，老客户端可能没带 body
	if err := httpx.DecodeJSON(r, &req); err == nil && req.RefreshToken != "" {
		candidates = append(candidates, req.RefreshToken)
	}
	if len(candidates) == 0 {
		httpx.Unauthorized(w, "未提供刷新令牌")
		return
	}

	var claims *auth.Claims
	for _, candidate := range candidates {
		if verified, err := s.Tokens.VerifyRefresh(candidate); err == nil {
			claims = verified
			break
		}
	}
	if claims == nil {
		httpx.Forbidden(w, "刷新令牌无效或已过期")
		return
	}

	if claims.IsGuest() {
		accessToken, err := s.Tokens.GenerateGuestAccess(claims.GuestID)
		if err != nil {
			httpx.Forbidden(w, "刷新令牌无效或已过期")
			return
		}
		auth.SetAccessTokenCookie(w, r, accessToken)
		httpx.OK(w, map[string]any{"success": true, "accessToken": accessToken})
		return
	}

	user, err := s.Users.FindByID(r.Context(), claims.UserID)
	if err != nil {
		httpx.Forbidden(w, "用户不存在")
		return
	}
	if user.Status == auth.StatusPending {
		httpx.Forbidden(w, "账号正在审核中")
		return
	}
	// 改密后旧 refresh 必须立即失效
	if user.TokenInvalidBefore != nil && !claims.IssuedAtTime().After(*user.TokenInvalidBefore) {
		httpx.Forbidden(w, "刷新令牌无效或已过期")
		return
	}

	accessToken, err := s.Tokens.GenerateAccess(user.ID, user.Role, user.Username)
	if err != nil {
		httpx.Forbidden(w, "刷新令牌无效或已过期")
		return
	}
	auth.SetAccessTokenCookie(w, r, accessToken)
	httpx.OK(w, map[string]any{"success": true, "accessToken": accessToken})
}

// handleLogout 清除鉴权 cookie，HTTP 场景没有 cookie，调用无害
func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	auth.ClearAuthCookies(w, r)
	httpx.OK(w, map[string]any{"success": true, "message": "已退出登录"})
}

// handleMe 返回当前登录用户
func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	claims := auth.ClaimsFrom(r.Context())
	if claims == nil {
		httpx.Unauthorized(w, "未提供认证令牌")
		return
	}
	if claims.IsGuest() {
		httpx.OK(w, map[string]any{"success": true, "user": guestUserView()})
		return
	}
	user, err := s.Users.FindByID(r.Context(), claims.UserID)
	if errors.Is(err, store.ErrUserNotFound) {
		httpx.NotFound(w, "用户不存在")
		return
	}
	if err != nil {
		httpx.InternalError(w, "me", err)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "user": toUserView(user)})
}

// handleRegistrationMode 公开接口，登录、注册页据此决定展示方式
func (s *Server) handleRegistrationMode(w http.ResponseWriter, r *http.Request) {
	settings, err := s.Settings.Get(r.Context())
	if err != nil {
		httpx.InternalError(w, "registration-mode", err)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "mode": settings.RegistrationMode})
}

// handlePublicSettings 返回前端启动所需的公开设置，无需鉴权；dataSourceConfig、bilibili 凭证等不下发
func (s *Server) handlePublicSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := s.Settings.Get(r.Context())
	if err != nil {
		httpx.InternalError(w, "public-settings", err)
		return
	}

	matrix := settings.RoomPermissionMatrix
	if len(matrix) == 0 {
		matrix = json.RawMessage("null")
	}

	// 房间悬浮入口开关来自 config/ui-prefs.json，不在库里
	prefs := s.uiPrefs()

	// EasyTier 组网提示已就绪时，公开设置里标记自动组网已开启；
	// App 连接页据此给出提示，并据此触发自动组网。
	easytierAutoMesh := false
	if s.Easytier != nil {
		if hint, ok := s.Easytier.Snapshot(); ok && hint.Ready {
			easytierAutoMesh = true
		}
	}

	httpx.OK(w, map[string]any{
		"success": true,
		"settings": map[string]any{
			"registrationMode":          settings.RegistrationMode,
			"roomCreationMode":          settings.RoomCreationMode,
			"betaFeaturesEnabled":       settings.BetaFeaturesEnabled,
			"dashDisabled":              settings.DashDisabled,
			"bilibiliDefaultParseMode":  settings.BilibiliDefaultParseMode,
			"bilibiliPgcDefaultMode":    settings.BilibiliPgcDefaultMode,
			"playsvideoEnabled":         settings.PlaysvideoEnabled,
			"roomPermissionMatrix":      matrix,
			"announceAutoPopupOnUpdate": settings.AnnounceAutoPopupOnUpdate,
			"roomDefaultMusicVolume":    settings.RoomDefaultMusicVolume,
			"showVoiceChatButton":       prefs.ShowVoiceChatButton,
			"showTrafficPanel":          prefs.ShowTrafficPanel,
			"live2dEnabled":             prefs.Live2DEnabled,
			"appVersion":                LocalVersion(s.Cfg.ProjectRoot),
			"desktopManaged":            isDesktopManaged(),
			"easytierAutoMesh":          easytierAutoMesh,
		},
	})
}

// writeAudit 写审计日志，失败只记录日志不中断主流程
func (s *Server) writeAudit(ctx context.Context, entry store.AuditEntry) {
	if s.Audit == nil {
		return
	}
	if err := s.Audit.Write(ctx, entry); err != nil {
		logAuditError(err)
	}
}

// clientIP 取真实客户端 IP。
//
// 只有对端确实是本机回环/本机网卡（本地反代或 cloudflared）时才信任转发头：
// 直连的公网请求带 X-Forwarded-For 一律忽略，避免伪造审计与限流来源。
// Cloudflare Tunnel 场景优先用边缘覆盖写入的 CF-Connecting-IP，其次 XFF 第一跳。
func clientIP(r *http.Request) string {
	host := remoteHost(r.RemoteAddr)
	if !isLocalAddrText(host) {
		return host
	}
	if forwarded := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); forwarded != "" {
		if ip := net.ParseIP(forwarded); ip != nil {
			return ip.String()
		}
	}
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		first := strings.TrimSpace(strings.Split(xff, ",")[0])
		if ip := net.ParseIP(first); ip != nil {
			return ip.String()
		}
	}
	return host
}
