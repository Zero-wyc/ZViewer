package api

// 桌面壳「独立窗口」的准入与启动（评论窗、角色窗）
//
// 安全边界：仅当 ZVIEWER_DESKTOP=1 且壳可执行文件存在时可用，且请求必须来自本机，
// 签发的短时登录票据不能发给远端；房间读取权限复用 canReadRoom，游客也能开窗
//（评论区游客可发言）

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/httpx"
)

// commentsWindowLaunchGap 是同一房间重复请求的抑制窗口
const commentsWindowLaunchGap = 2 * time.Second

var (
	commentsWindowMu   sync.Mutex
	commentsWindowLast = map[string]time.Time{}
)

func (s *Server) registerDesktopWindowRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/desktop/capabilities", s.Auth.Require(s.handleDesktopCapabilities))
	mux.HandleFunc("POST /api/desktop/comments-window", s.Auth.Require(func(w http.ResponseWriter, r *http.Request) {
		s.handleDesktopWindow(w, r, commentsWindowKind)
	}))
	mux.HandleFunc("POST /api/desktop/live2d-window", s.Auth.Require(func(w http.ResponseWriter, r *http.Request) {
		s.handleDesktopWindow(w, r, live2DWindowKind)
	}))
	// 壳内嵌页面的登录态：不需要用户登录，凭壳内管理令牌换一份本机管理员票据
	mux.HandleFunc("POST /api/desktop/session", s.Auth.RequireDesktopOrAdmin(s.handleDesktopSession))
}

// desktopCapabilities 是 /api/desktop/capabilities 的返回体
type desktopCapabilities struct {
	Available   bool   `json:"available"`
	SameMachine bool   `json:"sameMachine"`
	Reason      string `json:"reason,omitempty"`
}

func (s *Server) handleDesktopCapabilities(w http.ResponseWriter, r *http.Request) {
	caps := resolveDesktopCapabilities(r)
	httpx.OK(w, map[string]any{
		"success":     true,
		"available":   caps.Available,
		"sameMachine": caps.SameMachine,
		"reason":      caps.Reason,
	})
}

// desktopWindowKind 描述由桌面壳拉起的独立窗口种类
//
// 两种窗口链路一致：签发票据、拼回环 URL、起壳进程、去重，只差页面路径与命令行开关
type desktopWindowKind struct {
	// key 用于去重与错误信息，同一种窗口加同一房间短时间内只开一个
	key string
	// flag 是传给桌面壳的命令行开关
	flag string
	// route 拼在 /room/{房间号} 后面
	route string
}

var (
	commentsWindowKind = desktopWindowKind{
		key:   "comments-window",
		flag:  "--comments-window-url",
		route: "/comments-window",
	}
	// live2DWindowKind 是透明角色窗口，只有 Live2D 模型浮在桌面上
	live2DWindowKind = desktopWindowKind{
		key:   "live2d-window",
		flag:  "--live2d-window-url",
		route: "/live2d-window",
	}
)

// handleDesktopWindow 让壳开一个独立窗口
//
// 新窗口是独立的 WebView2 进程和 profile，拿不到浏览器里的 httpOnly cookie，
// 所以签发短时票据放进 URL，页面加载时写入本地存储，后续请求走 Bearer
func (s *Server) handleDesktopWindow(w http.ResponseWriter, r *http.Request, kind desktopWindowKind) {
	endpoint := "POST /api/desktop/" + kind.key
	var payload struct {
		RoomID string `json:"roomId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || strings.TrimSpace(payload.RoomID) == "" {
		httpx.BadRequest(w, "缺少房间号")
		return
	}
	roomID := strings.TrimSpace(payload.RoomID)

	caps := resolveDesktopCapabilities(r)
	if !caps.Available {
		httpx.Fail(w, http.StatusServiceUnavailable, caps.Reason)
		return
	}

	claims := auth.ClaimsFrom(r.Context())
	allowed, err := s.canReadRoom(r.Context(), roomID, claims)
	if err != nil {
		httpx.InternalError(w, endpoint, err)
		return
	}
	if !allowed {
		httpx.Forbidden(w, "没有该房间的查看权限")
		return
	}

	tokens, err := s.issueDesktopWindowTokens(claims)
	if err != nil {
		httpx.InternalError(w, endpoint, err)
		return
	}

	target := s.desktopWindowURL(kind, roomID, tokens.AccessToken, tokens.RefreshToken)
	if target == "" {
		httpx.Fail(w, http.StatusServiceUnavailable, "未找到可用的本机回环地址")
		return
	}

	dedupeKey := kind.key + ":" + roomID
	commentsWindowMu.Lock()
	last := commentsWindowLast[dedupeKey]
	if time.Since(last) < commentsWindowLaunchGap {
		commentsWindowMu.Unlock()
		httpx.OK(w, map[string]any{"success": true, "launched": false, "url": target})
		return
	}
	commentsWindowLast[dedupeKey] = time.Now()
	commentsWindowMu.Unlock()

	if err := launchDesktopWindow(desktopShellExecutable(), kind.flag, target); err != nil {
		httpx.Fail(w, http.StatusInternalServerError, "启动独立窗口失败："+err.Error())
		return
	}
	httpx.OK(w, map[string]any{"success": true, "launched": true})
}

// desktopSessionUsername 是壳内嵌页面使用的本机账号
const desktopSessionUsername = "root"

// handleDesktopSession 给桌面壳内嵌的网页端发一份本机登录态
//
// 壳窗口是独立的 WebView2，用户不会在里面登录；没有正式账号时页面只能当游客，
// 游客被定期清理后 token 失效，房间归属与站点通行证一起丢失（表现为
// AUTH_REQUIRED: Site access is required）。这里用壳内管理令牌换 root 票据，
// 页面加载时由 desktopWindow 引导逻辑写进本地存储。
//
// 安全边界与独立窗口一致：必须 ZVIEWER_DESKTOP=1、令牌逐字相等、请求来自本机。
func (s *Server) handleDesktopSession(w http.ResponseWriter, r *http.Request) {
	const endpoint = "POST /api/desktop/session"
	caps := resolveDesktopCapabilities(r)
	if !caps.Available {
		httpx.Fail(w, http.StatusServiceUnavailable, caps.Reason)
		return
	}
	if s.Users == nil {
		httpx.Fail(w, http.StatusServiceUnavailable, "用户库未就绪")
		return
	}
	user, err := s.Users.FindByUsername(r.Context(), desktopSessionUsername)
	if err != nil {
		httpx.Fail(w, http.StatusServiceUnavailable, "找不到本机管理员账号 "+desktopSessionUsername)
		return
	}
	if user.Status != "" && !strings.EqualFold(user.Status, "active") {
		httpx.Fail(w, http.StatusForbidden, "本机管理员账号不可用")
		return
	}
	tokens, err := s.Tokens.Generate(user.ID, user.Role, user.Username)
	if err != nil {
		httpx.InternalError(w, endpoint, err)
		return
	}
	httpx.OK(w, map[string]any{
		"success":      true,
		"accessToken":  tokens.AccessToken,
		"refreshToken": tokens.RefreshToken,
		"user": map[string]any{
			"id":       user.ID,
			"username": user.Username,
			"role":     user.Role,
		},
	})
}

// issueDesktopWindowTokens 为当前身份签发一组票据
//
// 有效期沿用常规 access（1h）与 refresh（30d，游客 7d），页面在 access 过期时自动续签
func (s *Server) issueDesktopWindowTokens(claims *auth.Claims) (auth.Tokens, error) {
	if claims == nil {
		return auth.Tokens{}, errors.New("缺少登录身份")
	}
	if claims.UserID > 0 {
		return s.Tokens.Generate(claims.UserID, claims.Role, claims.Username)
	}
	return s.Tokens.GenerateGuest(claims.GuestID)
}

// desktopWindowURL 拼出壳加载的页面地址
//
// 必须是回环 HTTP：HTTPS 模式下壳为内嵌页单独开 127.0.0.1 的 HTTP 端口（LOOPBACK_HTTP_PORT）
// HTTP 模式下页面本身是 http，可复用 PORT；页面在 http 上前端才走 Bearer 鉴权
func (s *Server) desktopWindowURL(kind desktopWindowKind, roomID, accessToken, refreshToken string) string {
	origin := ""
	if port := strings.TrimSpace(os.Getenv("LOOPBACK_HTTP_PORT")); port != "" {
		origin = "http://127.0.0.1:" + port
	} else if strings.EqualFold(os.Getenv("HTTPS"), "false") {
		if port := strings.TrimSpace(os.Getenv("PORT")); port != "" {
			origin = "http://127.0.0.1:" + port
		}
	}
	if origin == "" {
		return ""
	}
	query := url.Values{}
	query.Set("desktopWindow", "1")
	query.Set("desktopToken", accessToken)
	query.Set("desktopRefresh", refreshToken)
	return origin + "/room/" + url.PathEscape(roomID) + kind.route + "?" + query.Encode()
}

// resolveDesktopCapabilities 汇总能否开独立窗口的全部条件
func resolveDesktopCapabilities(r *http.Request) desktopCapabilities {
	sameMachine := requestFromLocalMachine(r)
	caps := desktopCapabilities{SameMachine: sameMachine}
	switch {
	case !isDesktopManaged():
		caps.Reason = "当前不是桌面客户端托管的服务，无法创建独立窗口"
	case desktopShellExecutable() == "":
		caps.Reason = "未找到桌面客户端程序"
	case desktopLoopbackOrigin() == "":
		caps.Reason = "未找到本机回环地址"
	case !sameMachine:
		caps.Reason = "浏览器与桌面客户端不在同一台设备"
	default:
		caps.Available = true
	}
	return caps
}

// desktopShellExecutable 返回壳程序路径，由 desktop/controller 注入
func desktopShellExecutable() string {
	path := strings.TrimSpace(os.Getenv("ZVIEWER_DESKTOP_EXE"))
	if path == "" {
		return ""
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return ""
	}
	return path
}

// desktopLoopbackOrigin 与 desktopWindowURL 口径一致，只判断可用性
func desktopLoopbackOrigin() string {
	if strings.TrimSpace(os.Getenv("LOOPBACK_HTTP_PORT")) != "" {
		return "loopback"
	}
	if strings.EqualFold(os.Getenv("HTTPS"), "false") && strings.TrimSpace(os.Getenv("PORT")) != "" {
		return "http"
	}
	return ""
}

func launchDesktopWindow(exePath, flag, target string) error {
	cmd := exec.Command(exePath, flag+"="+target)
	cmd.Dir = filepath.Dir(exePath)
	if err := cmd.Start(); err != nil {
		return err
	}
	// 子进程自行退出，这里只负责回收，避免僵尸进程
	go func() { _ = cmd.Wait() }()
	return nil
}

// requestFromLocalMachine 判断请求是否来自本机直连。
//
// Cloudflare Tunnel、FRP 等反代都从 127.0.0.1 连接后端，只看 RemoteAddr 会把
// 公网访客误判为本机：隧道请求会带着公网 Host 与 CF-* 转发头，必须排除；
//
//	Host 也必须是 localhost、回环地址或本机网卡地址，避免公网域名反代直达。
func requestFromLocalMachine(r *http.Request) bool {
	if r == nil || requestHasForwardedHeaders(r) || !requestHostIsLocal(r.Host) {
		return false
	}
	host := remoteHost(r.RemoteAddr)
	ip := net.ParseIP(host)
	if ip == nil {
		return strings.EqualFold(host, "localhost")
	}
	if ip.IsLoopback() {
		return true
	}
	for _, local := range localInterfaceIPs() {
		if local.Equal(ip) && !local.IsUnspecified() {
			return true
		}
	}
	return false
}

// requestHasForwardedHeaders 判断请求是否经过 Cloudflare Tunnel / 反代。
// 这些头由边缘或反代写入，公网流量不会以「本机直连」身份通过。
func requestHasForwardedHeaders(r *http.Request) bool {
	if r == nil {
		return false
	}
	for _, name := range []string{"CF-Ray", "CF-Connecting-IP", "X-Forwarded-For", "X-Real-IP", "Forwarded"} {
		if strings.TrimSpace(r.Header.Get(name)) != "" {
			return true
		}
	}
	return false
}

// requestHostIsLocal 只接受本机名（localhost / *.localhost）、回环 IP 或本机网卡 IP。
func requestHostIsLocal(hostport string) bool {
	host := strings.TrimSpace(hostport)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else {
		host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil || ip.IsUnspecified() {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	for _, local := range localInterfaceIPs() {
		if local.Equal(ip) && !local.IsUnspecified() {
			return true
		}
	}
	return false
}

// remoteHost 取出 RemoteAddr 中的地址部分（去掉端口与方括号）。
func remoteHost(remoteAddr string) string {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return strings.Trim(host, "[]")
}

// isLocalAddrText 判断一个已去掉端口的地址是否属于本机直连。
func isLocalAddrText(host string) bool {
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil {
		return strings.EqualFold(host, "localhost")
	}
	if ip.IsLoopback() {
		return true
	}
	for _, local := range localInterfaceIPs() {
		if local.Equal(ip) && !local.IsUnspecified() {
			return true
		}
	}
	return false
}

var (
	localIPsOnce sync.Once
	localIPs     []net.IP
)

func localInterfaceIPs() []net.IP {
	localIPsOnce.Do(func() {
		addrs, err := net.InterfaceAddrs()
		if err != nil {
			return
		}
		for _, addr := range addrs {
			if netAddr, ok := addr.(*net.IPNet); ok {
				localIPs = append(localIPs, netAddr.IP)
			}
		}
	})
	return localIPs
}
