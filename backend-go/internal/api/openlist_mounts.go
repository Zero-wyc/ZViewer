package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/mountutil"
	"zviewer/backend/internal/netutil"
	"zviewer/backend/internal/openlist"
	"zviewer/backend/internal/proxy"
	"zviewer/backend/internal/store"
)

// openListMountType 是 UserMount.type 的取值
const openListMountType = "openlist"

// openListDisplayName 用于错误文案
const openListDisplayName = "OpenList"

// openListProxyPrefix 是 /resolve 返回给前端的相对路径
const openListProxyPrefix = "/api/openlist"

// registerOpenListMountRoutes 注册 OpenList 的挂载管理与解析端点
//
// 不走 WebDAV 协议，直接用 AList 的 HTTP API：地址要补 /dav、密码哈希后落库、
// 流代理透传的是 fs/get 返回的带签名 raw_url
func (s *Server) registerOpenListMountRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/openlist/mounts", s.Auth.Require(s.handleListOpenListMounts))
	mux.HandleFunc("POST /api/openlist/mounts/test", s.Auth.Require(s.handleTestOpenListMount))
	mux.HandleFunc("POST /api/openlist/mounts", s.Auth.Require(s.handleCreateOpenListMount))
	mux.HandleFunc("PUT /api/openlist/mounts/{id}", s.Auth.Require(s.handleUpdateOpenListMount))
	mux.HandleFunc("DELETE /api/openlist/mounts/{id}", s.Auth.Require(s.handleDeleteOpenListMount))
	mux.HandleFunc("GET /api/openlist/mounts/{id}/browse", s.Auth.Require(s.handleBrowseOpenListMount))
	mux.HandleFunc("GET /api/openlist/resolve", s.Auth.Require(s.handleResolveOpenListFile))
	mux.HandleFunc("GET /api/openlist/direct-url", s.Auth.Require(s.handleOpenListDirectURL))
	mux.HandleFunc("GET /api/openlist/me", s.Auth.Require(s.handleOpenListMe))
	mux.HandleFunc("GET /api/openlist/proxy", s.Auth.Require(s.handleOpenListProxyByMount))
	mux.HandleFunc("GET /api/openlist/search", s.Auth.Require(s.handleOpenListSearch))
}

// normalizeOpenListPassword 把明文密码转成 AList 哈希
//
// 存储层保存 sha256(明文+salt)，明文不落盘；服务层靠 64 位 hex 的形态
// 判断该走 /api/auth/login/hash 而不是 /api/auth/login；空值返回 nil
func normalizeOpenListPassword(password *string) *string {
	if password == nil || *password == "" {
		return nil
	}
	if openlist.IsHashedPassword(*password) {
		return password
	}
	hashed := openlist.HashPassword(*password)
	return &hashed
}

// openListParams 用挂载记录组装连接参数，地址走 OpenList 规范化
// 补 scheme 与 /dav，库里存的可能是用户手填的 192.168.1.5:5244
func openListParams(mount *store.Mount) (serverURL, username, password string) {
	return openlist.NormalizeServerURL(derefOr(mount.ServerURL, "")),
		derefOr(mount.Username, ""),
		derefOr(mount.Password, "")
}

// mountErrorStatus 把错误码映射成 HTTP 状态
//
// notFound=false 用于 /me 与 /search：账号信息与搜索没命中不是资源不存在，
// 404 会让前端误以为是路由问题
func mountErrorStatus(code string, fallback int, notFound bool) int {
	switch code {
	case openlist.CodeAuthFailed:
		return http.StatusUnauthorized
	case openlist.CodeNotFound:
		if notFound {
			return http.StatusNotFound
		}
	case openlist.CodeTimeout:
		return http.StatusGatewayTimeout
	case openlist.CodeUnreachable:
		return http.StatusBadGateway
	case openlist.CodeInvalidURL:
		return http.StatusBadRequest
	}
	return fallback
}

// requireOwnedOpenListMount 取当前用户拥有的挂载，并校验地址已配置
func (s *Server) requireOwnedOpenListMount(w http.ResponseWriter, r *http.Request, mountID int64) (*store.Mount, bool) {
	claims := auth.ClaimsFrom(r.Context())
	mount, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, openListMountType)
	if err != nil {
		if errors.Is(err, store.ErrMountNotFound) {
			failMount(w, http.StatusNotFound, "挂载不存在或无权限", "")
			return nil, false
		}
		httpx.InternalError(w, "GET /openlist", err)
		return nil, false
	}
	if mount.ServerURL == nil || *mount.ServerURL == "" {
		failMount(w, http.StatusBadRequest, "该挂载未配置服务器地址", "")
		return nil, false
	}
	return mount, true
}

func (s *Server) handleListOpenListMounts(w http.ResponseWriter, r *http.Request) {
	claims := auth.ClaimsFrom(r.Context())
	mounts, err := s.Mounts.ListByUserType(r.Context(), claims.UserID, openListMountType)
	if err != nil {
		httpx.InternalError(w, "GET /openlist/mounts", err)
		return
	}
	out := make([]mountDTO, 0, len(mounts))
	for _, m := range mounts {
		out = append(out, toMountDTO(m))
	}
	httpx.OK(w, map[string]any{"success": true, "mounts": out})
}

func (s *Server) handleTestOpenListMount(w http.ResponseWriter, r *http.Request) {
	var body mountBody
	if err := decodeOptionalJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体格式无效")
		return
	}
	serverURL, msg, code := body.requireServerURL()
	if msg != "" {
		failMount(w, http.StatusBadRequest, msg, code)
		return
	}
	params := body.params(serverURL, nil)
	// 先哈希再测试：明文密码打 /api/auth/login 也能通过，会造成「测试通过、保存后失败」
	password := derefOr(normalizeOpenListPassword(body.Password), "")
	if err := s.OpenList.TestConnection(
		r.Context(), openlist.NormalizeServerURL(strings.TrimSpace(serverURL)),
		params.Username, password, derefOr(body.Path, "/"),
	); err != nil {
		failMount(w, http.StatusBadRequest,
			errText(err, openListDisplayName+" 不可访问"), errCode(err))
		return
	}
	// 只回 success，不像 WebDAV 那样带 itemCount
	httpx.OK(w, map[string]any{"success": true})
}

func (s *Server) handleCreateOpenListMount(w http.ResponseWriter, r *http.Request) {
	var body mountBody
	if err := decodeOptionalJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体格式无效")
		return
	}
	if body.Name == nil || strings.TrimSpace(*body.Name) == "" {
		failMount(w, http.StatusBadRequest, "挂载名称不能为空", "")
		return
	}
	serverURL, msg, code := body.requireServerURL()
	if msg != "" {
		failMount(w, http.StatusBadRequest, msg, code)
		return
	}

	normalizedURL := openlist.NormalizeServerURL(serverURL)
	normalizedPassword := normalizeOpenListPassword(body.Password)
	requestedDirect := body.DirectLink != nil && *body.DirectLink
	effectiveDirect := mountutil.ResolveDirectLinkWithInternalCheck(normalizedURL, requestedDirect)

	params := body.params(normalizedURL, normalizedPassword)
	if err := s.OpenList.TestConnection(
		r.Context(), normalizedURL, params.Username, params.Password, params.Path,
	); err != nil {
		failMount(w, http.StatusBadRequest,
			errText(err, openListDisplayName+" 不可访问"), errCode(err))
		return
	}

	claims := auth.ClaimsFrom(r.Context())
	input := store.MountInput{
		UserID:     claims.UserID,
		Type:       openListMountType,
		Name:       strings.TrimSpace(*body.Name),
		ServerURL:  &normalizedURL,
		Path:       &params.Path,
		DirectLink: effectiveDirect,
	}
	if params.Username != "" {
		input.Username = &params.Username
	}
	// 匿名挂载：密码列写 NULL 而不是空串，前端据此判断「无需凭证」
	input.Password = normalizedPassword

	mount, err := s.Mounts.Create(r.Context(), input)
	if err != nil {
		httpx.InternalError(w, "POST /openlist/mounts", err)
		return
	}
	s.InvalidateMount(mount.ID)

	httpsWarning := mountutil.ProbeForMountSave(r.Context(), s.Mounts, mount)
	warning := resolveSaveWarning(mount, requestedDirect, httpsWarning)
	payload := map[string]any{"success": true, "mount": toMountDTO(mount)}
	if warning != "" {
		payload["warning"] = warning
	}
	httpx.JSON(w, http.StatusCreated, payload)
}

func (s *Server) handleUpdateOpenListMount(w http.ResponseWriter, r *http.Request) {
	mountID, ok := parseMountIDParam(w, r.PathValue("id"))
	if !ok {
		return
	}
	var body mountBody
	if err := decodeOptionalJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体格式无效")
		return
	}
	claims := auth.ClaimsFrom(r.Context())
	mount, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, openListMountType)
	if err != nil {
		if errors.Is(err, store.ErrMountNotFound) {
			failMount(w, http.StatusNotFound, "挂载不存在或无权限", "")
			return
		}
		httpx.InternalError(w, "PUT /openlist/mounts/:id", err)
		return
	}
	if body.Name == nil || strings.TrimSpace(*body.Name) == "" {
		failMount(w, http.StatusBadRequest, "挂载名称不能为空", "")
		return
	}
	serverURL, msg, code := body.requireServerURL()
	if msg != "" {
		failMount(w, http.StatusBadRequest, msg, code)
		return
	}
	normalizedURL := openlist.NormalizeServerURL(serverURL)

	// 密码三态：非空则规范化后覆盖、空串则清空、不传则保持原值
	nextPassword := mount.Password
	if body.Password != nil {
		nextPassword = normalizeOpenListPassword(body.Password)
	}
	requestedDirect := body.DirectLink != nil && *body.DirectLink
	effectiveDirect := mountutil.ResolveDirectLinkWithInternalCheck(normalizedURL, requestedDirect)

	nextPath := "/"
	if body.Path != nil && strings.TrimSpace(*body.Path) != "" {
		nextPath = strings.TrimSpace(*body.Path)
	}
	nextUsername := derefOr(body.Username, "")
	if nextUsername == "" {
		nextUsername = derefOr(mount.Username, "")
	}

	// 只在地址、凭证或路径变化时重测连通性，否则挂载不可达时改个名字都会失败
	serverChanged := mount.ServerURL == nil || *mount.ServerURL != normalizedURL
	credChanged := (body.Username != nil && nextUsername != derefOr(mount.Username, "")) ||
		(body.Password != nil && derefOr(nextPassword, "") != derefOr(mount.Password, ""))
	if serverChanged || credChanged || nextPath != derefOr(mount.Path, "/") {
		if err := s.OpenList.TestConnection(
			r.Context(), normalizedURL, nextUsername, derefOr(nextPassword, ""), nextPath,
		); err != nil {
			failMount(w, http.StatusBadRequest,
				errText(err, openListDisplayName+" 不可访问"), errCode(err))
			return
		}
	}

	httpsDirect := mount.HttpsDirect
	if serverChanged {
		// 旧探测结果对应旧地址，换了地址必须重探
		httpsDirect = nil
	}
	patch := store.MountPatch{
		Name:        strings.TrimSpace(*body.Name),
		ServerURL:   &normalizedURL,
		Path:        &nextPath,
		DirectLink:  effectiveDirect,
		HttpsDirect: httpsDirect,
		// OpenList 不用端口、apiKey、embyUserId，带现值避免被清空
		Port:       mount.Port,
		APIKey:     mount.APIKey,
		EmbyUserID: mount.EmbyUserID,
	}
	if nextUsername != "" {
		patch.Username = &nextUsername
	}
	patch.Password = nextPassword

	if err := s.Mounts.Update(r.Context(), mountID, claims.UserID, openListMountType, patch); err != nil {
		if errors.Is(err, store.ErrMountNotFound) {
			failMount(w, http.StatusNotFound, "挂载不存在或无权限", "")
			return
		}
		httpx.InternalError(w, "PUT /openlist/mounts/:id", err)
		return
	}
	s.InvalidateMount(mountID)

	updated, err := s.Mounts.FindOwned(r.Context(), mountID, claims.UserID, openListMountType)
	if err != nil {
		httpx.InternalError(w, "PUT /openlist/mounts/:id", err)
		return
	}
	httpsWarning := mountutil.ProbeForMountSave(r.Context(), s.Mounts, updated)
	warning := resolveSaveWarning(updated, requestedDirect, httpsWarning)
	payload := map[string]any{"success": true, "mount": toMountDTO(updated)}
	if warning != "" {
		payload["warning"] = warning
	}
	httpx.OK(w, payload)
}

func (s *Server) handleDeleteOpenListMount(w http.ResponseWriter, r *http.Request) {
	mountID, ok := parseMountIDParam(w, r.PathValue("id"))
	if !ok {
		return
	}
	claims := auth.ClaimsFrom(r.Context())
	if err := s.Mounts.Delete(r.Context(), mountID, claims.UserID, openListMountType); err != nil {
		if errors.Is(err, store.ErrMountNotFound) {
			failMount(w, http.StatusNotFound, "挂载不存在或无权限", "")
			return
		}
		httpx.InternalError(w, "DELETE /openlist/mounts/:id", err)
		return
	}
	s.InvalidateMount(mountID)
	httpx.OK(w, map[string]any{"success": true})
}

func (s *Server) handleBrowseOpenListMount(w http.ResponseWriter, r *http.Request) {
	mountID, ok := parseMountIDParam(w, r.PathValue("id"))
	if !ok {
		return
	}
	mount, ok := s.requireOwnedOpenListMount(w, r, mountID)
	if !ok {
		return
	}
	query := r.URL.Query()
	browsePath := query.Get("path")
	if browsePath == "" {
		browsePath = derefOr(mount.Path, "/")
	}
	page := atoiOr(query.Get("page"), 1)
	perPage := atoiOr(query.Get("perPage"), 100)

	serverURL, username, password := openListParams(mount)
	key := serverURL + "|" + username + "|" + browsePath + "|" +
		strconv.Itoa(page) + "|" + strconv.Itoa(perPage)
	listing, err := s.openListDirs.Run(key, func() (*openlist.DirListing, error) {
		return s.OpenList.ListDirPaged(r.Context(), serverURL, username, password, browsePath, page, perPage)
	})
	if err != nil {
		failMount(w, mountErrorStatus(errCode(err), http.StatusBadRequest, true),
			errText(err, "浏览 "+openListDisplayName+" 失败"), errCode(err))
		return
	}

	entries := make([]entryDTO, 0, len(listing.Entries))
	for _, e := range listing.Entries {
		fullPath := browsePath + "/" + e.Name
		if strings.HasSuffix(browsePath, "/") {
			fullPath = browsePath + e.Name
		}
		item := entryDTO{Name: e.Name, Path: fullPath, Type: "file", Size: &e.Size}
		if e.IsDir {
			item.Type = "directory"
		}
		if e.Modified != "" {
			modified := e.Modified
			item.LastModified = &modified
		}
		entries = append(entries, item)
	}
	httpx.OK(w, map[string]any{
		"success":  true,
		"entries":  entries,
		"total":    listing.Total,
		"provider": listing.Provider,
	})
}

func (s *Server) handleResolveOpenListFile(w http.ResponseWriter, r *http.Request) {
	mountID, targetPath, ok := s.parseResolveParams(w, r)
	if !ok {
		return
	}
	mount, ok := s.requireOwnedOpenListMount(w, r, mountID)
	if !ok {
		return
	}
	serverURL, username, password := openListParams(mount)
	// 与 /proxy、/stream 共用缓存键：投片时的 fs/get 把 raw_url 写进缓存，首播直接命中
	cacheKey := openListCacheKey(mountID, targetPath)
	info, err := s.OpenList.CachedFileInfo(r.Context(), cacheKey, serverURL, username, password, targetPath)
	if err != nil {
		failMount(w, mountErrorStatus(errCode(err), http.StatusBadRequest, true),
			errText(err, "解析 "+openListDisplayName+" 文件失败"), errCode(err))
		return
	}
	name := info.Name
	if name == "" {
		name = targetPath
	}
	httpx.OK(w, map[string]any{
		"success": true,
		"title":   name,
		"videoUrl": openListProxyPrefix + "/proxy?mountId=" + strconv.FormatInt(mountID, 10) +
			"&path=" + urlQueryEscape(targetPath),
		"format":   string(proxy.DetectMediaFormat(name)),
		"duration": 0,
		"size":     info.Size,
	})
}

func (s *Server) handleOpenListDirectURL(w http.ResponseWriter, r *http.Request) {
	mountID, targetPath, ok := s.parseResolveParams(w, r)
	if !ok {
		return
	}
	mount, ok := s.requireOwnedOpenListMount(w, r, mountID)
	if !ok {
		return
	}
	// 内网地址不返回直链：浏览器连不到 192.168.x.x 的 raw_url，只会停在「加载中」
	// 挂载层的 directLink 可能被旧数据绕过，这里必须再拦一次
	if netutil.IsInternalServerURL(derefOr(mount.ServerURL, "")) {
		failMount(w, http.StatusBadRequest,
			"该挂载为内网地址，无法使用直链模式，请使用服务器转发", "INTERNAL_NETWORK_FORBIDDEN")
		return
	}
	serverURL, username, password := openListParams(mount)
	info, err := s.OpenList.FetchFileInfo(r.Context(), serverURL, username, password, targetPath)
	if err != nil {
		failMount(w, mountErrorStatus(errCode(err), http.StatusBadRequest, true),
			errText(err, "获取 "+openListDisplayName+" 直链失败"), errCode(err))
		return
	}
	name := info.Name
	if name == "" {
		name = targetPath
	}
	httpx.OK(w, map[string]any{
		"success":   true,
		"directUrl": mountutil.UpgradeDirectURLValidated(r.Context(), s.Mounts, mount, info.RawURL),
		"format":    string(proxy.DetectMediaFormat(name)),
	})
}

func (s *Server) handleOpenListMe(w http.ResponseWriter, r *http.Request) {
	mountID, ok := parseMountIDQuery(w, r)
	if !ok {
		return
	}
	mount, ok := s.requireOwnedOpenListMount(w, r, mountID)
	if !ok {
		return
	}
	serverURL, username, password := openListParams(mount)
	info, err := s.OpenList.Me(r.Context(), serverURL, username, password)
	if err != nil {
		failMount(w, mountErrorStatus(errCode(err), http.StatusBadRequest, false),
			errText(err, "获取 "+openListDisplayName+" 账号信息失败"), errCode(err))
		return
	}
	// 匿名挂载时 info 为 null，前端据此隐藏「账号信息」区块；键必须保留，不能省略
	var payload map[string]any
	if info == nil {
		payload = map[string]any{"success": true, "info": nil}
	} else {
		payload = map[string]any{"success": true, "info": json.RawMessage(info)}
	}
	httpx.OK(w, payload)
}

func (s *Server) handleOpenListSearch(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	if _, ok := query["mountId"]; !ok {
		failMount(w, http.StatusBadRequest, "缺少 mountId 或 keywords 参数", "")
		return
	}
	if _, ok := query["keywords"]; !ok {
		failMount(w, http.StatusBadRequest, "缺少 mountId 或 keywords 参数", "")
		return
	}
	mountID, err := strconv.ParseInt(query.Get("mountId"), 10, 64)
	if err != nil {
		failMount(w, http.StatusBadRequest, "mountId 不正确", "")
		return
	}
	keywords := strings.TrimSpace(query.Get("keywords"))
	if keywords == "" {
		failMount(w, http.StatusBadRequest, "keywords 不能为空", "")
		return
	}
	parent := query.Get("parent")
	if parent == "" {
		parent = "/"
	}
	mount, ok := s.requireOwnedOpenListMount(w, r, mountID)
	if !ok {
		return
	}
	serverURL, username, password := openListParams(mount)
	result, err := s.OpenList.SearchFiles(r.Context(), serverURL, username, password, parent, keywords)
	if err != nil {
		failMount(w, mountErrorStatus(errCode(err), http.StatusBadRequest, false),
			errText(err, "搜索 "+openListDisplayName+" 文件失败"), errCode(err))
		return
	}
	httpx.OK(w, map[string]any{"success": true, "entries": result.Entries, "total": result.Total})
}

// openListRawURL 取带缓存的 raw_url
//
// 缓存里存着已过期的签名直链时，由代理层收到 401/403/410 时失效缓存并
// 在单次请求内重取重试（ProxyHTTPUpstream 的 RetryURL）；fs/get 本身失败
// 是确定性错误，在这里再重试一次只会放大失败延迟与上游请求量
func (s *Server) openListRawURL(r *http.Request, cacheKey, serverURL, username, password, targetPath string) (*openlist.FileInfo, error) {
	return s.OpenList.CachedFileInfo(r.Context(), cacheKey, serverURL, username, password, targetPath)
}

func (s *Server) handleOpenListProxyByMount(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	if _, ok := query["mountId"]; !ok {
		failMount(w, http.StatusBadRequest, "缺少 mountId 参数", "")
		return
	}
	mountID, err := strconv.ParseInt(query.Get("mountId"), 10, 64)
	if err != nil {
		failMount(w, http.StatusBadRequest, "mountId 不正确", "")
		return
	}
	targetPath := strings.TrimSpace(query.Get("path"))
	if targetPath == "" {
		failMount(w, http.StatusBadRequest, "缺少 path 参数", "")
		return
	}
	mount, ok := s.requireOwnedOpenListMount(w, r, mountID)
	if !ok {
		return
	}
	serverURL, username, password := openListParams(mount)
	cacheKey := openListCacheKey(mountID, targetPath)
	s.proxyOpenListFile(w, r, "openlist-proxy", "OpenList 代理流错误", cacheKey,
		serverURL, username, password, targetPath)
}

// openListCacheKey 是 OpenList 签名直链的缓存键，统一成「挂载 + 路径」而不是 movieId
//
// 投片（/resolve、/direct-url）、播放（/stream）与手动代理（/proxy）共用同一份缓存，
// 任一路径预热后其余都能命中
func openListCacheKey(mountID int64, targetPath string) string {
	return "mount:" + strconv.FormatInt(mountID, 10) + "|" + targetPath
}

// proxyOpenListFile 是 /proxy 与 /stream 共用的转发实现
func (s *Server) proxyOpenListFile(
	w http.ResponseWriter, r *http.Request, logTag, errorMessage, cacheKey,
	serverURL, username, password, targetPath string,
) {
	info, err := s.openListRawURL(r, cacheKey, serverURL, username, password, targetPath)
	if err != nil {
		failMount(w, mountErrorStatus(errCode(err), http.StatusBadRequest, true),
			errText(err, "打开 "+openListDisplayName+" 流失败"), errCode(err))
		return
	}
	name := info.Name
	if name == "" {
		name = targetPath
	}
	proxy.ProxyHTTPUpstream(w, r, proxy.HTTPOptions{
		URL:                info.RawURL,
		CORS:               proxy.CORSWildcard,
		DefaultContentType: proxy.ContentTypeForFormat(proxy.DetectMediaFormat(name)),
		LogTag:             logTag,
		ErrorMessage:       errorMessage,
		// 上游对 raw_url 回 401/403/410 基本等于签名过期：未写出响应前失效缓存
		// 并取新 raw_url 重试一次当前请求，避免把过期状态直接回给播放器
		RetryOnStatus: []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusGone},
		RetryURL: func(ctx context.Context, _ int) (string, bool) {
			s.OpenList.InvalidateRawURL(cacheKey)
			info, err := s.OpenList.CachedFileInfo(ctx, cacheKey, serverURL, username, password, targetPath)
			if err != nil || info.RawURL == "" {
				return "", false
			}
			return info.RawURL, true
		},
		OnUpstreamStatus: func(status int) {
			if status == http.StatusUnauthorized || status == http.StatusForbidden ||
				status == http.StatusGone {
				s.OpenList.InvalidateRawURL(cacheKey)
			}
		},
	})
}

// atoiOr 解析整数，失败或非正数时取 fallback
func atoiOr(raw string, fallback int) int {
	if raw == "" {
		return fallback
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v <= 0 {
		return fallback
	}
	return v
}

// parseMountIDQuery 解析 /me 这类只有 mountId 的 query
func parseMountIDQuery(w http.ResponseWriter, r *http.Request) (int64, bool) {
	query := r.URL.Query()
	if _, ok := query["mountId"]; !ok {
		failMount(w, http.StatusBadRequest, "缺少 mountId 参数", "")
		return 0, false
	}
	id, err := strconv.ParseInt(query.Get("mountId"), 10, 64)
	if err != nil {
		failMount(w, http.StatusBadRequest, "mountId 不正确", "")
		return 0, false
	}
	return id, true
}
