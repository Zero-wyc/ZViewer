package api

import (
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/emby"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/jellyfin"
	"zviewer/backend/internal/mediaapi"
	"zviewer/backend/internal/mountutil"
	"zviewer/backend/internal/netutil"
	"zviewer/backend/internal/proxy"
	"zviewer/backend/internal/store"
)

// embyLikeKind 参数化 Emby 与 Jellyfin 的对外差异
//
// 两者共用一套 handler，上游协议是两套独立实现；Jellyfin 12 不接受 /emby 前缀
// 与 X-Emby-Token，路径也从 /Users/{id}/Items 改为 /Items
type embyLikeKind struct {
	MountType string // UserMount.type
	Label     string // 错误文案里的显示名
	Prefix    string // /api/{prefix}
	// FallbackCode 非客户端错误时的默认错误码
	FallbackCode string
	// Protocol 上游协议：路径前缀、鉴权方式、令牌参数名
	Protocol mediaapi.Protocol
}

var (
	embyKind = embyLikeKind{
		MountType: "emby", Label: "Emby", Prefix: "emby", FallbackCode: "EMBY_ERROR",
		Protocol: emby.Protocol,
	}
	jellyfinKind = embyLikeKind{
		MountType: "jellyfin", Label: "Jellyfin", Prefix: "jellyfin", FallbackCode: "JELLYFIN_ERROR",
		Protocol: jellyfin.Protocol,
	}
)

// registerEmbyRoutes 注册 Emby 与 Jellyfin 两套端点（一套 handler 注册两次）
func (s *Server) registerEmbyRoutes(mux *http.ServeMux) {
	for _, kind := range []embyLikeKind{embyKind, jellyfinKind} {
		base := "/api/" + kind.Prefix
		// 海报免认证：<img> 无法带 Authorization 头，HTTP 部署下 httpOnly cookie 也不可用
		// tag 是认证接口签发的资源凭证，不能用上游缓存 hash 代替
		mux.HandleFunc("GET "+base+"/mounts/{id}/image", s.handleEmbyMountImage(kind))

		mux.HandleFunc("GET "+base+"/mounts", s.Auth.Require(s.handleEmbyListMounts(kind)))
		mux.HandleFunc("POST "+base+"/mounts/test", s.Auth.Require(s.handleEmbyTestMount(kind)))
		mux.HandleFunc("POST "+base+"/mounts", s.Auth.Require(s.handleEmbyCreateMount(kind)))
		mux.HandleFunc("PUT "+base+"/mounts/{id}", s.Auth.Require(s.handleEmbyUpdateMount(kind)))
		mux.HandleFunc("DELETE "+base+"/mounts/{id}", s.Auth.Require(s.handleEmbyDeleteMount(kind)))
		mux.HandleFunc("GET "+base+"/mounts/{id}/browse", s.Auth.Require(s.handleEmbyBrowseMount(kind)))
		mux.HandleFunc("GET "+base+"/mounts/{id}/search", s.Auth.Require(s.handleEmbySearchMount(kind)))
		mux.HandleFunc("GET "+base+"/resolve", s.Auth.Require(s.handleEmbyResolve(kind)))
		mux.HandleFunc("GET "+base+"/movie-source", s.Auth.Require(s.handleEmbyMovieSource(kind)))
		mux.HandleFunc("GET "+base+"/proxy", s.Auth.Require(s.handleEmbyProxy(kind)))
		mux.HandleFunc("GET "+base+"/stream", s.Auth.Require(s.handleEmbyStream(kind)))
	}
}

// embyErrorCode 提取业务错误码：
func embyErrorCode(kind embyLikeKind, err error) string {
	var embyErr *emby.Error
	if errors.As(err, &embyErr) {
		if embyErr.Code != "" {
			return embyErr.Code
		}
		return kind.FallbackCode
	}
	return "UNREACHABLE"
}

// embyErrorMessage 对应 extractErrorMessage：有文案用文案，否则用 fallback
func embyErrorMessage(err error, fallback string) string {
	if err != nil && err.Error() != "" {
		return err.Error()
	}
	return fallback
}

// embyErrorStatus 对应 mapMountErrorCodeToStatus
//
// timeout 传 0 表示不特判 TIMEOUT
func embyErrorStatus(code string, fallback int, notFound bool, timeout int) int {
	if code == "AUTH_FAILED" {
		return http.StatusUnauthorized
	}
	if notFound && code == "NOT_FOUND" {
		return http.StatusNotFound
	}
	if timeout != 0 && code == "TIMEOUT" {
		return timeout
	}
	return fallback
}

// failEmby 下发带 code 的错误，code 为空时省略该字段
func failEmby(w http.ResponseWriter, status int, message, code string) {
	failMount(w, status, message, code)
}

// embyStreamError 是 /stream 的 StreamMovieError 收尾
// 熔断命中（FromCache）不打日志；headers 已发出时只能断连
func embyStreamError(w http.ResponseWriter, tag string, err *proxy.StreamError, extra string) {
	if !err.FromCache {
		suffix := ""
		if extra != "" {
			suffix = " " + extra
		}
		log.Printf("[%s] stream %s %d: %s%s", tag, err.Code, err.Status, err.Message, suffix)
	}
	httpx.FailWithCode(w, err.Status, err.Message, err.Code)
}

// embyEntry 是 browse 与 search 共用的条目 DTO
//
// 字段用指针加 omitempty：缺失字段必须整个键不出现，下发 "" 会让前端的 ?? 默认值失效
type embyEntry struct {
	Name               *string `json:"name,omitempty"`
	Path               *string `json:"path,omitempty"`
	Type               string  `json:"type"`
	EmbyType           *string `json:"embyType,omitempty"`
	ChildCount         int     `json:"childCount"`
	ImageTag           *string `json:"imageTag,omitempty"`
	ProductionYear     *int    `json:"productionYear,omitempty"`
	IndexNumber        *int    `json:"indexNumber,omitempty"`
	ParentIndexNumber  *int    `json:"parentIndexNumber,omitempty"`
	Duration           *int    `json:"duration,omitempty"`
	FilePath           *string `json:"filePath,omitempty"`
	RecursiveItemCount *int    `json:"recursiveItemCount,omitempty"`
}

// playableTypes 可直接播放的条目类型，其余按目录处理
var playableTypes = map[string]bool{
	"Movie": true, "Video": true, "Episode": true, "TvSeries": true,
}

func mapEmbyEntries(items []emby.EmbyItem) []embyEntry {
	entries := make([]embyEntry, 0, len(items))
	for _, item := range items {
		isFile := item.Type != nil && playableTypes[*item.Type]
		if !isFile && item.IsFile != nil && *item.IsFile {
			isFile = true
		}
		entryType := "directory"
		if isFile {
			entryType = "file"
		}
		entry := embyEntry{
			Type:       entryType,
			EmbyType:   item.Type,
			ChildCount: 0,
			FilePath:   item.Path,
		}
		if item.ID != "" {
			id := item.ID
			entry.Path = &id
		}
		entry.Name = item.Name
		if item.ChildCount != nil {
			entry.ChildCount = *item.ChildCount
		}
		// 无海报的条目 Emby 返回空 ImageTags，此时不下发 imageTag：
		// 下发 "" 会让前端「有 tag 才渲染 <img>」的判断失效
		if item.ImageTags != nil && item.ImageTags.Primary != "" {
			tag := item.ImageTags.Primary
			entry.ImageTag = &tag
		}
		entry.ProductionYear = item.ProductionYear
		entry.IndexNumber = item.IndexNumber
		entry.ParentIndexNumber = item.ParentIndexNumber
		if item.RunTimeTicks != nil {
			// 1 tick = 100ns，前端单位为秒（四舍五入）
			seconds := int(math.Round(float64(*item.RunTimeTicks) / 10_000_000))
			entry.Duration = &seconds
		}
		entry.RecursiveItemCount = item.RecursiveItemCount
		entries = append(entries, entry)
	}
	return entries
}

// embyMountBody 用 any 接收以保留原始 JSON 值，缺失判断按 JS 真值语义
type embyMountBody struct {
	Name       any `json:"name"`
	ServerURL  any `json:"serverUrl"`
	APIKey     any `json:"apiKey"`
	Username   any `json:"username"`
	Password   any `json:"password"`
	DirectLink any `json:"directLink"`
	// 更新时用来区分「没传」与「传了空」
	raw map[string]json.RawMessage
}

func decodeEmbyBody(r *http.Request) (embyMountBody, error) {
	body := embyMountBody{}
	raw := map[string]json.RawMessage{}
	if err := httpx.DecodeJSON(r, &raw); err != nil {
		// 空体或非法 JSON 视为空对象（express.json 允许空体）
		return embyMountBody{raw: map[string]json.RawMessage{}}, nil
	}
	body.raw = raw
	for key, dst := range map[string]*any{
		"name": &body.Name, "serverUrl": &body.ServerURL, "apiKey": &body.APIKey,
		"username": &body.Username, "password": &body.Password, "directLink": &body.DirectLink,
	} {
		if value, ok := raw[key]; ok {
			*dst = decodeAny(value)
		}
	}
	return body, nil
}

func decodeAny(raw json.RawMessage) any {
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil
	}
	return value
}

// has 判断键是否出现过（对应 `x !== undefined`）
func (b embyMountBody) has(key string) bool {
	_, ok := b.raw[key]
	return ok
}

// jsTruthy 按 JS 真值语义判断，用于凭证与名称的非空校验
func jsTruthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case string:
		return v != ""
	case bool:
		return v
	case float64:
		return v != 0
	default:
		// 数组 / 对象在 JS 里恒为真
		return true
	}
}

// jsString 复刻 JS 的 String(x)，把非字符串凭证交给登录逻辑
func jsString(value any) string {
	switch v := value.(type) {
	case nil:
		return "undefined"
	case string:
		return v
	case bool:
		if v {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	default:
		encoded, err := json.Marshal(v)
		if err != nil {
			return ""
		}
		return string(encoded)
	}
}

// stringValue 对应 `typeof x === 'string'` 的取值
func stringValue(value any) (string, bool) {
	text, ok := value.(string)
	return text, ok
}

// requireOwnedEmbyMount 校验 mountId 归属并取挂载，同时取出 path 参数
func (s *Server) requireOwnedEmbyMount(
	w http.ResponseWriter, r *http.Request, kind embyLikeKind,
) (*store.Mount, string, bool) {
	query := r.URL.Query()
	if !query.Has("mountId") {
		failEmby(w, http.StatusBadRequest, "缺少 mountId 参数", "")
		return nil, "", false
	}
	raw := query.Get("mountId")
	mountID := int64(0)
	if raw != "" {
		parsed, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			failEmby(w, http.StatusBadRequest, "mountId 不正确", "")
			return nil, "", false
		}
		mountID = parsed
	}
	targetPath := strings.TrimSpace(query.Get("path"))
	if targetPath == "" {
		failEmby(w, http.StatusBadRequest, "缺少 path 参数", "")
		return nil, "", false
	}

	claims := auth.ClaimsFrom(r.Context())
	mount, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, kind.MountType)
	if err != nil {
		if errors.Is(err, store.ErrMountNotFound) {
			failEmby(w, http.StatusNotFound, "挂载不存在或无权限", "")
			return nil, "", false
		}
		httpx.InternalError(w, "GET /api/"+kind.Prefix+"/proxy", err)
		return nil, "", false
	}
	if mount.ServerURL == nil || *mount.ServerURL == "" {
		failEmby(w, http.StatusBadRequest, "该挂载未配置服务器地址", "")
		return nil, "", false
	}
	return mount, targetPath, true
}

// findOwnedEmbyMount 是 browse / search / resolve 的归属校验
func (s *Server) findOwnedEmbyMount(
	w http.ResponseWriter, r *http.Request, kind embyLikeKind, rawID string,
) (*store.Mount, bool) {
	mountID, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil {
		failEmby(w, http.StatusBadRequest, "挂载 ID 不正确", "INVALID_PARAMS")
		return nil, false
	}
	claims := auth.ClaimsFrom(r.Context())
	mount, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, kind.MountType)
	if err != nil {
		if errors.Is(err, store.ErrMountNotFound) {
			failEmby(w, http.StatusNotFound, "挂载不存在或无权限", "")
			return nil, false
		}
		httpx.InternalError(w, "GET /api/"+kind.Prefix+"/mounts", err)
		return nil, false
	}
	return mount, true
}

// mountSession 取挂载会话，登录结果有缓存，不会每次请求都重新认证
//
// Jellyfin 12 的登录端点与鉴权头都与 Emby 不同，必须按挂载类型选客户端
func (s *Server) mountSession(r *http.Request, mount *store.Mount) (*mediaapi.Session, error) {
	if mount.Type == jellyfinKind.MountType {
		return jellyfin.ResolveSession(r.Context(), mount)
	}
	return emby.ResolveSession(r.Context(), mount)
}

// derefEmbyID 取指针值，nil 返回空串
func derefEmbyID(id *string) string {
	if id == nil {
		return ""
	}
	return *id
}

// sameOptional 判断两个可空凭证字段是否等价，nil 与 "" 都视为未配置
//
// 按值比较，否则一次没改密码的保存也会触发重新登录
func sameOptional(a, b *string) bool {
	return derefEmbyID(a) == derefEmbyID(b)
}

// mountWithPatch 把 patch 合成为一条临时挂载记录，用于用新凭证解析 userId
//
// 库里的记录仍是旧值，直接拿它解析只会得到旧账号的用户
func mountWithPatch(mount *store.Mount, patch store.MountPatch) *store.Mount {
	probe := *mount
	probe.Name = patch.Name
	probe.ServerURL = patch.ServerURL
	probe.Port = patch.Port
	probe.Path = patch.Path
	probe.Username = patch.Username
	probe.Password = patch.Password
	probe.APIKey = patch.APIKey
	probe.EmbyUserID = patch.EmbyUserID
	probe.DirectLink = patch.DirectLink
	probe.HttpsDirect = patch.HttpsDirect
	return &probe
}

func (s *Server) handleEmbyListMounts(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		claims := auth.ClaimsFrom(r.Context())
		mounts, err := s.Mounts.ListByUserType(r.Context(), claims.UserID, kind.MountType)
		if err != nil {
			log.Printf("[%s] list mounts error: %v", kind.Prefix, err)
			httpx.Fail(w, http.StatusInternalServerError, "获取 "+kind.Label+" 挂载列表失败")
			return
		}
		items := make([]mountDTO, 0, len(mounts))
		for _, mount := range mounts {
			items = append(items, toMountDTO(mount))
		}
		httpx.OK(w, map[string]any{"success": true, "mounts": items})
	}
}

func (s *Server) handleEmbyTestMount(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, _ := decodeEmbyBody(r)
		serverURL, ok := stringValue(body.ServerURL)
		if !ok || strings.TrimSpace(serverURL) == "" {
			failEmby(w, http.StatusBadRequest, "服务器地址不能为空", "INVALID_URL")
			return
		}
		if !jsTruthy(body.APIKey) && (!jsTruthy(body.Username) || !jsTruthy(body.Password)) {
			failEmby(w, http.StatusBadRequest, "请填写 API Key，或用户名与密码", "MISSING_CREDENTIALS")
			return
		}

		token := ""
		if apiKey, isString := stringValue(body.APIKey); isString && strings.TrimSpace(apiKey) != "" {
			token = strings.TrimSpace(apiKey)
		}
		userID, userName, serverID := "", "", ""
		if token == "" {
			result, err := mediaapi.LoginWithProtocol(r.Context(), kind.Protocol,
				strings.TrimSpace(serverURL), jsString(body.Username), jsString(body.Password))
			if err != nil {
				code := embyErrorCode(kind, err)
				failEmby(w, http.StatusBadRequest, embyErrorMessage(err, "连接 "+kind.Label+" 失败"), code)
				return
			}
			token, userID, userName, serverID = result.Token, result.UserID, result.UserName, result.ServerID
		}
		// API Key 模式拿不到用户信息，需再请求 /Users/Me
		if userID == "" {
			client := mediaapi.NewClientWithProtocol(strings.TrimSpace(serverURL), token, kind.Protocol)
			me, err := client.Me(r.Context())
			if err != nil {
				code := embyErrorCode(kind, err)
				failEmby(w, http.StatusBadRequest, embyErrorMessage(err, "连接 "+kind.Label+" 失败"), code)
				return
			}
			userID, userName, serverID = me.ID, me.Name, me.ServerID
		}
		httpx.OK(w, map[string]any{
			"success":  true,
			"userId":   userID,
			"userName": userName,
			"serverId": serverID,
		})
	}
}

func (s *Server) handleEmbyCreateMount(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, _ := decodeEmbyBody(r)
		name, nameIsString := stringValue(body.Name)
		if !nameIsString || strings.TrimSpace(name) == "" {
			failEmby(w, http.StatusBadRequest, "挂载名称不能为空", "INVALID_PARAMS")
			return
		}
		serverURL, urlIsString := stringValue(body.ServerURL)
		if !urlIsString || strings.TrimSpace(serverURL) == "" {
			failEmby(w, http.StatusBadRequest, "服务器地址不能为空", "INVALID_URL")
			return
		}
		if !jsTruthy(body.APIKey) && (!jsTruthy(body.Username) || !jsTruthy(body.Password)) {
			failEmby(w, http.StatusBadRequest, "请填写 API Key，或用户名与密码", "MISSING_CREDENTIALS")
			return
		}

		// 建挂载时先测连接并把 userId 落库，之后播放不再请求 /Users/Me
		var embyUserID string
		token := ""
		if apiKey, isString := stringValue(body.APIKey); isString && strings.TrimSpace(apiKey) != "" {
			token = strings.TrimSpace(apiKey)
		}
		if token == "" {
			result, err := mediaapi.LoginWithProtocol(r.Context(), kind.Protocol,
				strings.TrimSpace(serverURL), jsString(body.Username), jsString(body.Password))
			if err != nil {
				code := embyErrorCode(kind, err)
				failEmby(w, http.StatusBadRequest, embyErrorMessage(err, "连接 "+kind.Label+" 失败"), code)
				return
			}
			embyUserID = result.UserID
			token = result.Token
		}
		if embyUserID == "" {
			client := mediaapi.NewClientWithProtocol(strings.TrimSpace(serverURL), token, kind.Protocol)
			me, err := client.Me(r.Context())
			if err != nil {
				code := embyErrorCode(kind, err)
				failEmby(w, http.StatusBadRequest, embyErrorMessage(err, "连接 "+kind.Label+" 失败"), code)
				return
			}
			embyUserID = me.ID
		}

		claims := auth.ClaimsFrom(r.Context())
		normalized := netutil.NormalizeServerURLWithScheme(serverURL)
		input := store.MountInput{
			UserID:    claims.UserID,
			Type:      kind.MountType,
			Name:      strings.TrimSpace(name),
			ServerURL: &normalized,
			APIKey:    optionalTrimmed(body.APIKey),
			Username:  optionalTrimmed(body.Username),
			Password:  optionalRaw(body.Password),
			// 只认 directLink === true；内网强制中转是影片级判定，不在挂载级处理
			DirectLink: body.DirectLink == true,
		}
		if embyUserID != "" {
			input.EmbyUserID = &embyUserID
		}
		mount, err := s.Mounts.Create(r.Context(), input)
		if err != nil {
			log.Printf("[%s] create mount error: %v", kind.Prefix, err)
			httpx.Fail(w, http.StatusInternalServerError, "创建 "+kind.Label+" 挂载失败")
			return
		}
		s.InvalidateMount(mount.ID)
		warning := mountutil.ProbeForMountSave(r.Context(), s.Mounts, mount)
		payload := map[string]any{"success": true, "mount": toMountDTO(mount)}
		if warning != "" {
			payload["warning"] = warning
		}
		httpx.JSON(w, http.StatusCreated, payload)
	}
}

func (s *Server) handleEmbyUpdateMount(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		mountID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		if err != nil {
			failEmby(w, http.StatusBadRequest, "挂载 ID 不正确", "INVALID_PARAMS")
			return
		}
		claims := auth.ClaimsFrom(r.Context())
		mount, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, kind.MountType)
		if err != nil {
			if errors.Is(err, store.ErrMountNotFound) {
				failEmby(w, http.StatusNotFound, "挂载不存在或无权限", "")
				return
			}
			log.Printf("[%s] update mount error: %v", kind.Prefix, err)
			httpx.Fail(w, http.StatusInternalServerError, "更新 "+kind.Label+" 挂载失败")
			return
		}

		body, _ := decodeEmbyBody(r)
		patch := store.MountPatch{
			Name:        mount.Name,
			ServerURL:   mount.ServerURL,
			Port:        mount.Port,
			Path:        mount.Path,
			Username:    mount.Username,
			Password:    mount.Password,
			APIKey:      mount.APIKey,
			EmbyUserID:  mount.EmbyUserID,
			DirectLink:  mount.DirectLink,
			HttpsDirect: mount.HttpsDirect,
		}
		if name, ok := stringValue(body.Name); ok && strings.TrimSpace(name) != "" {
			patch.Name = strings.TrimSpace(name)
		}
		serverChanged := false
		if serverURL, ok := stringValue(body.ServerURL); ok && strings.TrimSpace(serverURL) != "" {
			normalized := netutil.NormalizeServerURLWithScheme(serverURL)
			patch.ServerURL = &normalized
			// 每次保存都重探 HTTPS 能力：用户会先配好反向代理再保存一次
			patch.HttpsDirect = nil
			// 归一只在地址真变时作废 userId，表单每次保存都会带上 serverUrl
			serverChanged = !sameOptional(&normalized, mount.ServerURL)
			if serverChanged {
				patch.EmbyUserID = nil
			}
		}
		if body.has("apiKey") {
			patch.APIKey = optionalTrimmed(body.APIKey)
		}
		if body.has("username") {
			patch.Username = optionalTrimmed(body.Username)
		}
		if body.has("password") {
			patch.Password = optionalRaw(body.Password)
		}
		if body.has("directLink") {
			patch.DirectLink = body.DirectLink == true
		}

		// 凭证变了就重新解析 userId，旧值属于旧账号，留着会查到别人的媒体库
		credentialsChanged := serverChanged ||
			(body.has("apiKey") && !sameOptional(patch.APIKey, mount.APIKey)) ||
			(body.has("username") && !sameOptional(patch.Username, mount.Username)) ||
			(body.has("password") && !sameOptional(patch.Password, mount.Password))
		if credentialsChanged {
			// 用 patch 后的临时记录解析；解析失败就清空，交给运行时的登录结果填充
			patch.EmbyUserID = nil
			if session, err := s.mountSession(r, mountWithPatch(mount, patch)); err == nil && session.UserID != "" {
				userID := session.UserID
				patch.EmbyUserID = &userID
			}
		}

		if err := s.Mounts.Update(r.Context(), mountID, claims.UserID, kind.MountType, patch); err != nil {
			if errors.Is(err, store.ErrMountNotFound) {
				failEmby(w, http.StatusNotFound, "挂载不存在或无权限", "")
				return
			}
			log.Printf("[%s] update mount error: %v", kind.Prefix, err)
			httpx.Fail(w, http.StatusInternalServerError, "更新 "+kind.Label+" 挂载失败")
			return
		}
		s.InvalidateMount(mountID)
		updated, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, kind.MountType)
		if err != nil {
			updated = mount
		}
		warning := mountutil.ProbeForMountSave(r.Context(), s.Mounts, updated)
		payload := map[string]any{"success": true, "mount": toMountDTO(updated)}
		if warning != "" {
			payload["warning"] = warning
		}
		httpx.OK(w, payload)
	}
}

func (s *Server) handleEmbyDeleteMount(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		mountID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		if err != nil {
			failEmby(w, http.StatusBadRequest, "挂载 ID 不正确", "INVALID_PARAMS")
			return
		}
		claims := auth.ClaimsFrom(r.Context())
		if _, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, kind.MountType); err != nil {
			if errors.Is(err, store.ErrMountNotFound) {
				failEmby(w, http.StatusNotFound, "挂载不存在或无权限", "")
				return
			}
			log.Printf("[%s] delete mount error: %v", kind.Prefix, err)
			httpx.Fail(w, http.StatusInternalServerError, "删除 "+kind.Label+" 挂载失败")
			return
		}
		if err := s.Mounts.Delete(r.Context(), mountID, claims.UserID, kind.MountType); err != nil {
			if errors.Is(err, store.ErrMountNotFound) {
				failEmby(w, http.StatusNotFound, "挂载不存在或无权限", "")
				return
			}
			log.Printf("[%s] delete mount error: %v", kind.Prefix, err)
			httpx.Fail(w, http.StatusInternalServerError, "删除 "+kind.Label+" 挂载失败")
			return
		}
		s.InvalidateMount(mountID)
		httpx.OK(w, map[string]any{"success": true})
	}
}

// optionalTrimmed 对应 `typeof x === 'string' && x.trim() ? x.trim() : null`
func optionalTrimmed(value any) *string {
	text, ok := stringValue(value)
	if !ok {
		return nil
	}
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

// optionalRaw 对应 `typeof x === 'string' && x ? x : null`，密码不 trim
func optionalRaw(value any) *string {
	text, ok := stringValue(value)
	if !ok || text == "" {
		return nil
	}
	return &text
}

func (s *Server) handleEmbyMountImage(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		mountID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		itemID := query.Get("itemId")
		tag := query.Get("tag")
		if err != nil || strings.TrimSpace(itemID) == "" {
			failEmby(w, http.StatusBadRequest, "缺少 mountId 或 itemId", "INVALID_PARAMS")
			return
		}
		grant, valid := s.verifyImageGrant(r, tag, kind.MountType, mountID, itemID)
		if !valid {
			httpx.Forbidden(w, "图片访问凭证无效或已过期，请刷新列表")
			return
		}
		mount, err := s.Mounts.FindByID(r.Context(), mountID, kind.MountType)
		if err != nil {
			httpx.NotFound(w, "挂载不存在")
			return
		}
		tag = grant.Tag

		maxWidth := 300
		if raw := query.Get("maxWidth"); raw != "" {
			if parsed, err := strconv.Atoi(raw); err == nil && parsed != 0 {
				maxWidth = parsed
			}
		}

		if maxWidth < 1 || maxWidth > 1280 {
			httpx.BadRequest(w, "海报尺寸超出范围")
			return
		}
		session, err := s.mountSession(r, mount)
		if err != nil {
			s.failEmbyImage(w, kind, err)
			return
		}
		image, err := session.Client.ItemImage(r.Context(), itemID, tag, maxWidth)
		if err == nil {
			writeEmbyImage(w, r, image)
			return
		}
		// 文件夹条目自身常无主海报，逐个试后代条目（竖版优先），与官方前端一致
		candidates, listErr := session.Client.FindPosterChildren(r.Context(), session.UserID, itemID)
		if listErr == nil {
			for _, childID := range candidates {
				child, childErr := session.Client.ItemImage(r.Context(), childID, "", maxWidth)
				if childErr != nil {
					continue
				}
				writeEmbyImage(w, r, child)
				return
			}
		}
		s.failEmbyImage(w, kind, err)
	}
}

// failEmbyImage 是海报端点的错误收尾（status 默认 404、超时 504）
func (s *Server) failEmbyImage(w http.ResponseWriter, kind embyLikeKind, err error) {
	log.Printf("[%s] mount image error: %v", kind.Prefix, err)
	code := embyErrorCode(kind, err)
	status := embyErrorStatus(code, http.StatusNotFound, false, http.StatusGatewayTimeout)
	failEmby(w, status, embyErrorMessage(err, "获取海报失败"), code)
}

// writeEmbyImage 输出海报，复刻 Express 的弱 ETag 与 304 行为
//
// 海报基本不变，Cache-Control 让浏览器复用本地缓存
func writeEmbyImage(w http.ResponseWriter, r *http.Request, image *emby.ImageResult) {
	etag := weakETag(image.Buffer)
	w.Header().Set("Content-Type", image.ContentType)
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("ETag", etag)
	if matchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.Header().Del("Content-Type")
		w.Header().Del("Content-Length")
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(image.Buffer)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(image.Buffer)
	}
}

// weakETag 复刻 etag 包的输出：W/"<长度十六进制>-<sha1 base64 前 27 位>"
func weakETag(body []byte) string {
	sum := sha1.Sum(body)
	digest := base64.StdEncoding.EncodeToString(sum[:])
	if len(digest) > 27 {
		digest = digest[:27]
	}
	size := strconv.FormatInt(int64(len(body)), 16)
	return `W/"` + size + "-" + digest + `"`
}

// matchesIfNoneMatch 判断 If-None-Match 是否命中，支持逗号分隔与 *
func matchesIfNoneMatch(header, etag string) bool {
	if header == "" {
		return false
	}
	for _, candidate := range strings.Split(header, ",") {
		trimmed := strings.TrimSpace(candidate)
		if trimmed == "*" || trimmed == etag || strings.TrimPrefix(trimmed, "W/") == strings.TrimPrefix(etag, "W/") {
			return true
		}
	}
	return false
}

func (s *Server) handleEmbyBrowseMount(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		mount, ok := s.findOwnedEmbyMount(w, r, kind, r.PathValue("id"))
		if !ok {
			return
		}
		browsePath := r.URL.Query().Get("path")
		session, err := s.mountSession(r, mount)
		if err != nil {
			s.failEmbyList(w, kind, err, "浏览 "+kind.Label+" 失败")
			return
		}
		var items []emby.EmbyItem
		if browsePath == "" || browsePath == "views" || browsePath == "/" {
			items, err = session.Client.UserViews(r.Context(), session.UserID)
		} else {
			items, err = session.Client.Items(r.Context(), session.UserID, browsePath, "")
		}
		if err != nil {
			s.failEmbyList(w, kind, err, "浏览 "+kind.Label+" 失败")
			return
		}
		httpx.OK(w, map[string]any{"success": true, "entries": s.authorizedEmbyEntries(r, kind, mount, items)})
	}
}

func (s *Server) handleEmbySearchMount(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		term := strings.TrimSpace(r.URL.Query().Get("term"))
		if term == "" {
			failEmby(w, http.StatusBadRequest, "搜索关键词不能为空", "INVALID_PARAMS")
			return
		}
		mount, ok := s.findOwnedEmbyMount(w, r, kind, r.PathValue("id"))
		if !ok {
			return
		}
		session, err := s.mountSession(r, mount)
		if err != nil {
			s.failEmbyList(w, kind, err, "搜索 "+kind.Label+" 失败")
			return
		}
		items, err := session.Client.Search(r.Context(), session.UserID, term)
		if err != nil {
			s.failEmbyList(w, kind, err, "搜索 "+kind.Label+" 失败")
			return
		}
		httpx.OK(w, map[string]any{"success": true, "entries": s.authorizedEmbyEntries(r, kind, mount, items)})
	}
}

// failEmbyList 是 browse / search 的错误收尾（默认 400、超时 504）
func (s *Server) failEmbyList(w http.ResponseWriter, kind embyLikeKind, err error, fallback string) {
	log.Printf("[%s] list error: %v", kind.Prefix, err)
	code := embyErrorCode(kind, err)
	status := embyErrorStatus(code, http.StatusBadRequest, false, http.StatusGatewayTimeout)
	failEmby(w, status, embyErrorMessage(err, fallback), code)
}

func (s *Server) handleEmbyResolve(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		if !query.Has("mountId") || !query.Has("path") {
			failEmby(w, http.StatusBadRequest, "缺少 mountId 或 path 参数", "INVALID_PARAMS")
			return
		}
		mountID, err := strconv.ParseInt(query.Get("mountId"), 10, 64)
		if err != nil {
			failEmby(w, http.StatusBadRequest, "mountId 不正确", "INVALID_PARAMS")
			return
		}
		itemID := query.Get("path")
		if strings.TrimSpace(itemID) == "" {
			failEmby(w, http.StatusBadRequest, "itemId 不能为空", "INVALID_PARAMS")
			return
		}
		claims := auth.ClaimsFrom(r.Context())
		mount, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, kind.MountType)
		if err != nil {
			if errors.Is(err, store.ErrMountNotFound) {
				failEmby(w, http.StatusNotFound, "挂载不存在或无权限", "")
				return
			}
			s.failEmbyResolve(w, kind, err, "解析 "+kind.Label+" 条目失败")
			return
		}
		session, err := s.mountSession(r, mount)
		if err != nil {
			s.failEmbyResolve(w, kind, err, "解析 "+kind.Label+" 条目失败")
			return
		}
		payload, err := emby.BuildResolvePayload(r.Context(), emby.ResolveParams{
			Session:       session,
			Mount:         mount,
			Mounts:        s.Mounts,
			ItemID:        itemID,
			MountID:       mountID,
			Prefix:        kind.Prefix,
			MediaSourceID: query.Get("ms"),
		})
		if err != nil {
			s.failEmbyResolve(w, kind, err, "解析 "+kind.Label+" 条目失败")
			return
		}
		payload["success"] = true
		httpx.OK(w, payload)
	}
}

// failEmbyResolve 收尾 resolve 的错误，恒回 400
func (s *Server) failEmbyResolve(w http.ResponseWriter, kind embyLikeKind, err error, fallback string) {
	log.Printf("[%s] resolve error: %v", kind.Prefix, err)
	failEmby(w, http.StatusBadRequest, embyErrorMessage(err, fallback), embyErrorCode(kind, err))
}

func (s *Server) handleEmbyMovieSource(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// 先做 read access 校验再解析 movieId，缺少 movieId 时文案来自该中间件
		movie, ok := s.requireMovieReadAccess(w, r)
		if !ok {
			return
		}
		movieID, err := proxy.MovieIDFromRequest(r)
		if err != nil {
			failEmby(w, http.StatusBadRequest, "movieId 不正确", "")
			return
		}
		resolved, err := s.Stream.ResolveMovie(r.Context(), movie, kind.MountType, nil)
		if err != nil {
			s.sendEmbyStreamResolveError(w, kind, err)
			return
		}
		if resolved.Mount == nil {
			failEmby(w, http.StatusNotFound, "未找到对应的 "+kind.Label+" 挂载配置", "")
			return
		}
		if resolved.Movie.Path == nil || *resolved.Movie.Path == "" {
			failEmby(w, http.StatusBadRequest, "该影片缺少 itemId 信息", "")
			return
		}
		session, err := s.mountSession(r, resolved.Mount)
		if err != nil {
			s.failEmbyResolve(w, kind, err, "解析 "+kind.Label+" 影片版本失败")
			return
		}
		id := movieID
		// 中转模式观众端不需要直链，不下发内嵌上游令牌的 directUrl；
		// 直链模式才按需解析重定向并返回浏览器可访问的真实地址
		directPlayback := resolved.Movie.DirectLink
		payload, err := emby.BuildResolvePayload(r.Context(), emby.ResolveParams{
			Session:                session,
			Mount:                  resolved.Mount,
			Mounts:                 s.Mounts,
			ItemID:                 *resolved.Movie.Path,
			MountID:                resolved.Mount.ID,
			Prefix:                 kind.Prefix,
			MediaSourceID:          r.URL.Query().Get("ms"),
			MovieID:                &id,
			ResolveDirectRedirects: directPlayback && r.URL.Query().Get("direct") == "1",
			OmitDirectURL:          !directPlayback,
		})
		if err != nil {
			s.failEmbyResolve(w, kind, err, "解析 "+kind.Label+" 影片版本失败")
			return
		}
		payload["success"] = true
		httpx.OK(w, payload)
	}
}

// sendEmbyStreamResolveError 处理 StreamMovieError（movie-source 分支）
func (s *Server) sendEmbyStreamResolveError(w http.ResponseWriter, kind embyLikeKind, err error) {
	var streamErr *proxy.StreamError
	if errors.As(err, &streamErr) {
		embyStreamError(w, kind.Prefix, streamErr, "")
		return
	}
	log.Printf("[%s] movie-source error: %v", kind.Prefix, err)
	httpx.Fail(w, http.StatusBadRequest, kind.Label+" 影片版本解析失败")
}

// hlsInvalidResource 是 resource 参数不合法的错误文案
const hlsInvalidResource = "无效的 HLS 资源路径"

// errInvalidHLSResource 表示 HLS 子资源校验失败
type errInvalidHLSResource struct{}

func (errInvalidHLSResource) Error() string { return hlsInvalidResource }

// resolveEmbyHLSResource 处理 ?resource= 参数（HLS 分片与密钥透传）
//
// resource 必须与主播放地址同源、同 videos/{itemId}/ 前缀，
// 否则 /proxy 就是任何人可用的开放代理
func resolveEmbyHLSResource(
	r *http.Request,
	proto mediaapi.Protocol,
	upstreamURL, itemID string,
) (string, error) {
	values, has := r.URL.Query()["resource"]
	if !has || len(values) != 1 {
		return upstreamURL, nil
	}
	base, err := url.Parse(upstreamURL)
	if err != nil {
		return "", errInvalidHLSResource{}
	}
	target, err := url.Parse(values[0])
	if err != nil {
		return "", errInvalidHLSResource{}
	}
	target = base.ResolveReference(target)
	if err := validateEmbyHLSResource(proto, target, base, itemID); err != nil {
		return "", err
	}
	query := target.Query()
	query.Set(proto.TokenQuery, base.Query().Get(proto.TokenQuery))
	target.RawQuery = query.Encode()
	return target.String(), nil
}

// validateEmbyHLSResource 校验子资源与主播放地址同源同前缀
func validateEmbyHLSResource(proto mediaapi.Protocol, target, upstream *url.URL, itemID string) error {
	if target.Scheme != upstream.Scheme || target.Host != upstream.Host {
		return errInvalidHLSResource{}
	}
	if target.User != nil {
		return errInvalidHLSResource{}
	}
	basePath := upstream.EscapedPath()
	videosAt := strings.LastIndex(strings.ToLower(basePath), "/videos/")
	prefix := basePath
	if videosAt >= 0 {
		prefix = basePath[:videosAt]
	} else if len(prefix) > 0 {
		// 与 JS 的 slice(0, -1) 一致，砍掉最后一个字符
		prefix = prefix[:len(prefix)-1]
	}
	// 上游播放列表的绝对路径可能省略协议前缀，两种前缀都放行
	prefixes := []string{prefix}
	if p := proto.PathPrefix; p != "" && strings.HasSuffix(strings.ToLower(prefix), strings.ToLower(p)) {
		prefixes = append(prefixes, prefix[:len(prefix)-len(p)])
	}
	expected := strings.ToLower("/videos/" + netutil.EncodeURIComponent(itemID) + "/")
	targetPath := strings.ToLower(target.EscapedPath())
	for _, candidate := range prefixes {
		if strings.HasPrefix(targetPath, strings.ToLower(candidate)+expected) {
			return nil
		}
	}
	return errInvalidHLSResource{}
}

// rewriteEmbyHLSURI 生成 m3u8 每条 URI 的改写函数
//
// 校验失败返回空串作废该条 URI；不能回退原地址，那会把带 api_key 的地址交给客户端
func rewriteEmbyHLSURI(r *http.Request, kind embyLikeKind, itemID, upstreamURL string) func(string, string) string {
	return func(uri, playlistURL string) string {
		base, err := url.Parse(upstreamURL)
		if err != nil {
			return ""
		}
		target, err := url.Parse(uri)
		if err != nil {
			return ""
		}
		target = base.ResolveReference(target)
		if err := validateEmbyHLSResource(kind.Protocol, target, base, itemID); err != nil {
			return ""
		}
		// 去掉上游令牌，代理地址里不能带 api_key，
		// 否则一份 playlist 就把服务器令牌发给每个观众
		query := target.Query()
		for _, key := range []string{"api_key", "apikey", "x-emby-token", "token"} {
			for existing := range query {
				if strings.EqualFold(existing, key) {
					query.Del(existing)
				}
			}
		}
		target.RawQuery = query.Encode()
		resourcePath := target.EscapedPath()
		if target.RawQuery != "" {
			resourcePath += "?" + target.RawQuery
		}

		// 保留原请求 query：at（转码开关）、ms（多版本选择）与前端追加的 token
		// 都必须跟随子资源请求；丢了 at 会让原生 HLS 被误判成转码，丢 token 则 Safari 401
		values := url.Values{}
		for key, list := range r.URL.Query() {
			for _, v := range list {
				values.Add(key, v)
			}
		}
		values.Del("resource")
		values.Set("resource", resourcePath)
		if movieID := values.Get("movieId"); movieID != "" {
			return "/api/" + kind.Prefix + "/stream?" + values.Encode()
		}
		values.Set("mountId", r.URL.Query().Get("mountId"))
		values.Set("path", itemID)
		return "/api/" + kind.Prefix + "/proxy?" + values.Encode()
	}
}

// embyUpstreamURL 拼上游播放地址，at=1 时指向服务端转码播放列表
//
// 路径前缀、播放列表文件名与令牌参数名由协议给出：Jellyfin 12 无 /emby 前缀，
// 转码列表是 master.m3u8，令牌参数是 ApiKey
func embyUpstreamURL(
	proto mediaapi.Protocol,
	baseURL, token, itemID string, audioTranscode bool, mediaSourceID string,
) string {
	msSuffix := ""
	if mediaSourceID != "" {
		msSuffix = "&MediaSourceId=" + netutil.EncodeURIComponent(mediaSourceID)
	}
	return proto.DirectURL(baseURL, token, itemID, audioTranscode, msSuffix)
}

func (s *Server) handleEmbyProxy(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		mount, targetPath, ok := s.requireOwnedEmbyMount(w, r, kind)
		if !ok {
			return
		}
		session, err := s.mountSession(r, mount)
		if err != nil {
			s.failEmbyProxy(w, kind, err, "代理 "+kind.Label+" 视频流失败")
			return
		}
		audioTranscode := r.URL.Query().Get("at") == "1"
		upstreamURL := embyUpstreamURL(
			kind.Protocol, session.Client.BaseURL, session.Token(), targetPath,
			audioTranscode, r.URL.Query().Get("ms"),
		)
		resolvedURL, err := resolveEmbyHLSResource(r, kind.Protocol, upstreamURL, targetPath)
		if err != nil {
			// 非 emby.Error 一律取 UNREACHABLE，状态码默认 502
			failEmby(w, http.StatusBadGateway, embyErrorMessage(err, hlsInvalidResource), "UNREACHABLE")
			return
		}
		s.proxyEmbyUpstream(w, r, kind, session, resolvedURL, upstreamURL, targetPath, audioTranscode)
	}
}

func (s *Server) handleEmbyStream(kind embyLikeKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		movie, ok := s.requireMovieReadAccess(w, r)
		if !ok {
			return
		}
		// 影片 serverUrl 不做归一化，挂载表与影片表存的已是同一串规范化地址
		resolved, err := s.Stream.ResolveMovie(r.Context(), movie, kind.MountType, nil)
		if err != nil {
			s.sendEmbyStreamResolveError(w, kind, err)
			return
		}
		if resolved.Mount == nil {
			failEmby(w, http.StatusNotFound, "未找到对应的 "+kind.Label+" 挂载配置", "")
			return
		}
		if resolved.Movie.Path == nil || *resolved.Movie.Path == "" {
			failEmby(w, http.StatusBadRequest, "该影片缺少 itemId 信息", "")
			return
		}
		session, err := s.mountSession(r, resolved.Mount)
		if err != nil {
			s.sendEmbyStreamProxyError(w, kind, err)
			return
		}
		itemID := *resolved.Movie.Path
		// 音轨不兼容时 resolve 会把 format 落成 hls；代理模式下 url 会被改写成
		// /api/<prefix>/stream?movieId=N，at=1 此时已丢，所以不能只看 url
		transcodeMode := r.URL.Query().Get("at")
		audioTranscode := transcodeMode == "1" ||
			(transcodeMode == "" && strings.EqualFold(derefEmbyID(resolved.Movie.Format), "hls"))
		upstreamURL := embyUpstreamURL(
			kind.Protocol, session.Client.BaseURL, session.Token(), itemID,
			audioTranscode, r.URL.Query().Get("ms"),
		)
		resolvedURL, err := resolveEmbyHLSResource(r, kind.Protocol, upstreamURL, itemID)
		if err != nil {
			// /stream 直接按 StreamError 自带的状态码返回
			embyStreamError(w, kind.Prefix, &proxy.StreamError{
				Message: hlsInvalidResource,
				Code:    "INVALID_RESOURCE",
				Status:  http.StatusBadRequest,
			}, "")
			return
		}
		s.proxyEmbyUpstream(w, r, kind, session, resolvedURL, upstreamURL, itemID, audioTranscode)
	}
}

// proxyEmbyUpstream 把上游字节流转发出去，proxy 与 stream 共用
func (s *Server) proxyEmbyUpstream(
	w http.ResponseWriter,
	r *http.Request,
	kind embyLikeKind,
	session *emby.Session,
	resolvedURL, upstreamURL, itemID string,
	audioTranscode bool,
) {
	upstreamHeaders := session.Client.Protocol().UpstreamHeaders(session.Token())
	upstreamHeaders["Referer"] = session.Client.BaseURL
	opts := proxy.HTTPOptions{
		URL: resolvedURL,
		Headers: proxy.UpstreamHeaders{
			Extra: upstreamHeaders,
		},
		CORS: proxy.CORSWildcard,
		DefaultContentType: func() string {
			if audioTranscode {
				return "application/x-mpegURL"
			}
			return "video/mp4"
		}(),
		LogTag:        kind.Prefix + "-proxy",
		ErrorMessage:  kind.Label + " 视频流代理失败",
		RewriteHLSUri: rewriteEmbyHLSURI(r, kind, itemID, upstreamURL),
	}
	if audioTranscode {
		// 转码冷启动要先等 ffmpeg 出首个分片，默认 30s 超时会误杀
		opts.TimeoutMs = 90_000
		opts.LogTag = kind.Prefix + "-proxy-transcode"
	}
	s.proxyEmbyHTTP(w, r, kind, opts)
}

// proxyEmbyHTTP 调用代理层转发
func (s *Server) proxyEmbyHTTP(w http.ResponseWriter, r *http.Request, kind embyLikeKind, opts proxy.HTTPOptions) {
	proxy.ProxyHTTPUpstream(w, r, opts)
}

// sendEmbyStreamProxyError 是 /stream 的非业务错误收尾，默认 502
func (s *Server) sendEmbyStreamProxyError(w http.ResponseWriter, kind embyLikeKind, err error) {
	log.Printf("[%s] stream error: %v", kind.Prefix, err)
	code := embyErrorCode(kind, err)
	status := embyErrorStatus(code, http.StatusBadGateway, false, 0)
	failEmby(w, status, embyErrorMessage(err, kind.Label+" 视频流代理失败"), code)
}

// failEmbyProxy 是 /proxy 的错误收尾，默认 502
func (s *Server) failEmbyProxy(w http.ResponseWriter, kind embyLikeKind, err error, fallback string) {
	log.Printf("[%s] proxy error: %v", kind.Prefix, err)
	code := embyErrorCode(kind, err)
	status := embyErrorStatus(code, http.StatusBadGateway, false, 0)
	failEmby(w, status, embyErrorMessage(err, fallback), code)
}
