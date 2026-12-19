package api

import (
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/openlist"
	"zviewer/backend/internal/proxy"
	"zviewer/backend/internal/store"
)

// registerMountStreamRoutes 挂载影片流代理
//
// 目前只接 OpenList，它是唯一「先换签名直链再代理」的源；webdav/ftp/emby/jellyfin
// 直接把文件字节转发出去，实现不同，随后单独接
func (s *Server) registerMountStreamRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/openlist/stream", s.Auth.Require(s.handleOpenListStream))
}

// requireMovieReadAccess 校验 movieId 参数、影片存在与房间可读，返回影片实体
//
// 失败时已写好响应，顺序固定为 400（参数）、404（影片）、403（准入）
// 影片流地址可以随意拼接，不校验准入等于把房主的 NAS 开放给全站
func (s *Server) requireMovieReadAccess(w http.ResponseWriter, r *http.Request) (*store.Movie, bool) {
	raw := r.URL.Query().Get("movieId")
	if raw == "" {
		raw = r.PathValue("movieId")
	}
	if raw == "" {
		httpx.BadRequest(w, "movieId 参数无效")
		return nil, false
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		httpx.BadRequest(w, "movieId 参数无效")
		return nil, false
	}
	movie, err := s.Movies.FindByID(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrMovieNotFound) {
			httpx.NotFound(w, "影片不存在")
			return nil, false
		}
		httpx.InternalError(w, "GET /api/*/stream", err)
		return nil, false
	}
	allowed, err := s.canReadRoom(r.Context(), movie.RoomID, auth.ClaimsFrom(r.Context()))
	if err != nil {
		httpx.InternalError(w, "GET /api/*/stream", err)
		return nil, false
	}
	if !allowed {
		httpx.Forbidden(w, "请先通过房间准入验证")
		return nil, false
	}
	return movie, true
}

// sendStreamError 统一输出影片流解析错误
//
// 状态码与 code 都下发，前端按 code 分流：AUTH_FAILED 提示检查挂载密码，NOT_FOUND 提示文件被移动
// 缓存命中的「影片不存在」不打日志，否则观众端自动重试会刷成日志风暴
func sendStreamError(w http.ResponseWriter, tag string, err error) {
	var se *proxy.StreamError
	if errors.As(err, &se) {
		if !se.FromCache {
			log.Printf("[%s] stream %s %d: %s", tag, se.Code, se.Status, se.Message)
		}
		httpx.FailWithCode(w, se.Status, se.Message, se.Code)
		return
	}
	// 状态码区分上游故障与客户端问题：反向代理/播放器据此决定重试
	var oe *openlist.Error
	if errors.As(err, &oe) {
		status := http.StatusBadGateway
		switch oe.Code {
		case openlist.CodeAuthFailed:
			status = http.StatusUnauthorized
		case openlist.CodeNotFound:
			status = http.StatusNotFound
		case openlist.CodeTimeout:
			status = http.StatusGatewayTimeout
		case openlist.CodeInvalidURL:
			status = http.StatusBadRequest
		}
		log.Printf("[%s] stream %s %d: %s", tag, oe.Code, status, oe.Message)
		httpx.FailWithCode(w, status, oe.Message, oe.Code)
		return
	}
	log.Printf("[%s] stream 内部错误: %v", tag, err)
	httpx.InternalError(w, "GET /api/*/stream", err)
}

func (s *Server) handleOpenListStream(w http.ResponseWriter, r *http.Request) {
	// 完全没传与传了非数字分成两种提示
	if r.URL.Query().Get("movieId") == "" {
		httpx.BadRequest(w, "缺少 movieId 参数")
		return
	}
	movie, ok := s.requireMovieReadAccess(w, r)
	if !ok {
		return
	}
	movieID := movie.ID

	resolved, err := s.Stream.ResolveMovie(r.Context(), movie, "openlist", &proxy.ResolveOptions{
		NormalizeServerURL: openlist.NormalizeServerURL,
	})
	if err != nil {
		sendStreamError(w, "openlist", err)
		return
	}

	// 锚定挂载存在时取挂载表最新地址（修改挂载地址后已投影片立即生效），
	// 无挂载的旧记录才回退影片添加时的快照
	serverURL := openlist.NormalizeServerURL(derefOr(resolved.Movie.ServerURL, ""))
	if resolved.Mount != nil && resolved.Mount.ServerURL != nil &&
		strings.TrimSpace(*resolved.Mount.ServerURL) != "" {
		serverURL = openlist.NormalizeServerURL(*resolved.Mount.ServerURL)
	}
	moviePath := *resolved.Movie.Path
	// 缓存键与 /resolve、/proxy 统一成「挂载+路径」，投片时解析出的 raw_url 首播即可命中
	// 挂载已删除的旧影片退回按 movieId 记，避免不同挂载的同名路径串用签名直链
	cacheKey := "movie:" + strconv.FormatInt(movieID, 10)
	if resolved.Mount != nil {
		cacheKey = openListCacheKey(resolved.Mount.ID, moviePath)
	}

	// 与 /api/openlist/proxy 共用转发与签名过期自愈逻辑，只有缓存 key 与日志前缀不同
	s.proxyOpenListFile(w, r, "openlist-stream", "OpenList 影片流错误", cacheKey,
		serverURL, resolved.Username, resolved.Password, moviePath)
}
