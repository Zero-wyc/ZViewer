package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/realtime"
	"zviewer/backend/internal/room"
	"zviewer/backend/internal/store"
)

// registerMovieRoutes 挂载影片 REST 路由
//
// ServeMux 按「更具体者优先」选路由，POST .../reorder 不会被 POST .../{movieId} 吞掉；
// DELETE 的 /movies 与 /movies/{movieId} 必须分别注册
func (s *Server) registerMovieRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/rooms/{roomId}/movies", s.Auth.Require(s.handleListMovies))
	mux.HandleFunc("POST /api/rooms/{roomId}/movies", s.Auth.Require(s.handleCreateMovie))
	mux.HandleFunc("POST /api/rooms/{roomId}/movies/reorder", s.Auth.Require(s.handleReorderMovies))
	mux.HandleFunc("PUT /api/rooms/{roomId}/movies/{movieId}", s.Auth.Require(s.handleUpdateMovie))
	mux.HandleFunc("DELETE /api/rooms/{roomId}/movies", s.Auth.Require(s.handleClearMovies))
	mux.HandleFunc("DELETE /api/rooms/{roomId}/movies/{movieId}", s.Auth.Require(s.handleDeleteMovie))

	// 点片权限：GET 房间内可读，PUT 仅 root/房主
	mux.HandleFunc("GET /api/rooms/{roomId}/movie-permission", s.Auth.Require(s.handleGetMoviePermission))
	mux.HandleFunc("PUT /api/rooms/{roomId}/movie-permission", s.Auth.Require(s.handleUpdateMoviePermission))
}

// movieDTO 是影片的对外表示，字段名与 types 逐字对齐
//
// username / password 恒为 null：凭证只在服务端流转，socket 广播也不下发
// acceptQuality / pages / sourceMeta 在 DB 里是 JSON 字符串，对外要还原成数组或对象，解析失败给 null
type movieDTO struct {
	ID                int64           `json:"id"`
	RoomID            string          `json:"roomId"`
	URL               string          `json:"url"`
	Title             string          `json:"title"`
	Cover             *string         `json:"cover"`
	Source            *string         `json:"source"`
	AudioURL          *string         `json:"audioUrl"`
	Format            *string         `json:"format"`
	VideoCodec        *string         `json:"videoCodec"`
	AudioCodec        *string         `json:"audioCodec"`
	Duration          *float64        `json:"duration"`
	Cid               *int64          `json:"cid"`
	CurrentQn         *int64          `json:"currentQn"`
	AcceptQuality     json.RawMessage `json:"acceptQuality"`
	Pages             json.RawMessage `json:"pages"`
	CurrentPage       *int64          `json:"currentPage"`
	ServerURL         *string         `json:"serverUrl"`
	SourceMountID     *int64          `json:"sourceMountId"`
	Path              *string         `json:"path"`
	Username          *string         `json:"username"`
	Password          *string         `json:"password"`
	DirectLink        bool            `json:"directLink"`
	ServerProxy       bool            `json:"serverProxy"`
	WasmEngine        bool            `json:"wasmEngine"`
	PlaysVideoEnabled bool            `json:"playsvideoEnabled"`
	CLIOnly           bool            `json:"cliOnly"`
	MultiVersion      bool            `json:"multiVersion"`
	SourceMeta        json.RawMessage `json:"sourceMeta"`
	Order             int64           `json:"order"`
	CreatedAt         string          `json:"createdAt"`
	UpdatedAt         string          `json:"updatedAt"`
}

func toMovieDTO(m *store.Movie) movieDTO {
	return movieDTO{
		ID:                m.ID,
		RoomID:            m.RoomID,
		URL:               m.URL,
		Title:             m.Title,
		Cover:             m.Cover,
		Source:            m.Source,
		AudioURL:          m.AudioURL,
		Format:            m.Format,
		VideoCodec:        m.VideoCodec,
		AudioCodec:        m.AudioCodec,
		Duration:          m.Duration,
		Cid:               m.Cid,
		CurrentQn:         m.CurrentQn,
		AcceptQuality:     jsonArrayOrNull(m.AcceptQuality),
		Pages:             jsonArrayOrNull(m.Pages),
		CurrentPage:       m.CurrentPage,
		ServerURL:         m.ServerURL,
		SourceMountID:     m.SourceMountID,
		Path:              m.Path,
		Username:          nil,
		Password:          nil,
		DirectLink:        m.DirectLink,
		ServerProxy:       m.ServerProxy,
		WasmEngine:        m.WasmEngine,
		PlaysVideoEnabled: m.PlaysVideoEnabled,
		CLIOnly:           m.CLIOnly,
		MultiVersion:      m.MultiVersion,
		SourceMeta:        sourceMetaOrNull(m.SourceMeta),
		Order:             m.Order,
		CreatedAt:         isoMillis(m.CreatedAt),
		UpdatedAt:         isoMillis(m.UpdatedAt),
	}
}

// isoMillis 按 JS Date#toISOString 的格式输出，毫秒固定三位并带 Z
func isoMillis(t time.Time) string {
	if t.IsZero() {
		return "0001-01-01T00:00:00.000Z"
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// jsonArrayOrNull 只在值确实是 JSON 数组时透传，其余一律 null
func jsonArrayOrNull(raw *string) json.RawMessage {
	if raw == nil {
		return jsonNull
	}
	trimmed := strings.TrimSpace(*raw)
	if !strings.HasPrefix(trimmed, "[") || !json.Valid([]byte(trimmed)) {
		return jsonNull
	}
	return json.RawMessage(trimmed)
}

// sourceMetaOrNull 要求对象且含可重新解析的身份字段，缺了它前端拿去重解析会立刻失败
//
// ani/kazumi/cms/crawler 用 sourceId；hghub 插件源没有 sourceId，改用 plugin 定位，
// 必须原样透传，否则 hghub 影片在列表、刷新、观众端播放都报「插件源影片元数据缺失」
func sourceMetaOrNull(raw *string) json.RawMessage {
	if raw == nil {
		return jsonNull
	}
	trimmed := strings.TrimSpace(*raw)
	if !strings.HasPrefix(trimmed, "{") || !json.Valid([]byte(trimmed)) {
		return jsonNull
	}
	var probe struct {
		SourceID *string `json:"sourceId"`
		Kind     *string `json:"kind"`
		Plugin   *string `json:"plugin"`
	}
	if err := json.Unmarshal([]byte(trimmed), &probe); err != nil {
		return jsonNull
	}
	if probe.SourceID == nil {
		hghub := probe.Kind != nil && *probe.Kind == "hghub" &&
			probe.Plugin != nil && strings.TrimSpace(*probe.Plugin) != ""
		if !hghub {
			return jsonNull
		}
	}
	return json.RawMessage(trimmed)
}

// sensitiveURLParams 是媒体服务器直链里可能内嵌上游凭证的 query 参数名
var sensitiveURLParams = map[string]bool{
	"api_key":              true,
	"apikey":               true,
	"x-emby-token":         true,
	"x-mediabrowser-token": true,
	"token":                true,
}

// sanitizeMovieURL 去掉 Emby/Jellyfin 直链 URL 中内嵌的上游令牌。
//
// 影片 url 会经 REST 列表与 socket 广播给房间内所有成员；直链播放由
// /api/<prefix>/movie-source 按需实时解析，不需要把长期凭证写进 DTO/广播
func sanitizeMovieURL(raw string, source string) string {
	if source != "emby" && source != "jellyfin" {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.RawQuery == "" {
		return raw
	}
	query := u.Query()
	changed := false
	for key := range query {
		if sensitiveURLParams[strings.ToLower(key)] {
			query.Del(key)
			changed = true
		}
	}
	if !changed {
		return raw
	}
	u.RawQuery = query.Encode()
	return u.String()
}

var jsonNull = json.RawMessage("null")

// canControlRoom 判断 root 或房间 owner
func canControlRoom(claims *auth.Claims, room *store.Room) bool {
	if claims == nil {
		return false
	}
	if claims.Role == auth.RoleRoot {
		return true
	}
	return claims.UserID > 0 && room.OwnerUserID != nil && *room.OwnerUserID == claims.UserID
}

// canReadRoom 判断能否读取房间内容
//
// 顺序有意义：先 root/owner（房间关闭也能管），再要求房间 active，最后才看有没有未结束的会话；
// 游客按 guestId 匹配会话
func (s *Server) canReadRoom(ctx context.Context, roomID string, claims *auth.Claims) (bool, error) {
	if claims == nil {
		return false, nil
	}
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			return false, nil
		}
		return false, err
	}
	if claims.Role == auth.RoleRoot {
		return true, nil
	}
	if claims.UserID > 0 && room.OwnerUserID != nil && *room.OwnerUserID == claims.UserID {
		return true, nil
	}
	if room.Status != "active" {
		return false, nil
	}
	if claims.UserID == 0 && claims.GuestID == "" {
		return false, nil
	}
	return s.Rooms.HasActiveSession(ctx, roomID, claims.UserID, claims.GuestID)
}

// requireRoomRead 校验房间存在且可读，返回 false 时已写好响应
func (s *Server) requireRoomRead(w http.ResponseWriter, r *http.Request, roomID string) bool {
	ok, err := s.Rooms.Exists(r.Context(), roomID)
	if err != nil {
		httpx.InternalError(w, "GET /rooms/:roomId/movies", err)
		return false
	}
	if !ok {
		httpx.NotFound(w, "房间不存在")
		return false
	}
	allowed, err := s.canReadRoom(r.Context(), roomID, auth.ClaimsFrom(r.Context()))
	if err != nil {
		httpx.InternalError(w, "GET /rooms/:roomId/movies", err)
		return false
	}
	if !allowed {
		httpx.Forbidden(w, "请先通过房间准入验证")
		return false
	}
	return true
}

// requireRoomControl 校验房间存在且调用者是 root/房主，并返回房间
func (s *Server) requireRoomControl(w http.ResponseWriter, r *http.Request, roomID, scope string) (*store.Room, bool) {
	return s.requireRoomControlMsg(w, r, roomID, scope, "无权限：仅 root 或房间创建者可操作影片")
}

// moviePermissionOf 解析房间列里的点片权限原始 JSON，语义由 room 包定义
func moviePermissionOf(raw string) room.MoviePermission {
	return room.ParseMoviePermission(raw)
}

// moviePermissionBody 是 PUT movie-permission 的入参
//
// userId/guestId 与 allowed 必须成对出现，只给一半无法表达是加白还是加黑；游客用 guestId 指定
type moviePermissionBody struct {
	AllowMembers *bool   `json:"allowMembers"`
	UserID       *int64  `json:"userId"`
	GuestID      *string `json:"guestId"`
	Allowed      *bool   `json:"allowed"`
}

// canRequestMovie 判定成员（非 root/房主）能否向房间点片
//
// RoomSvc 未装配时拒绝；root/房主走 canControlRoom，不经过这里
func (s *Server) canRequestMovie(ctx context.Context, claims *auth.Claims, roomID string) bool {
	if s.RoomSvc == nil || claims == nil {
		return false
	}
	var userID *int64
	if claims.UserID > 0 {
		id := claims.UserID
		userID = &id
	}
	return s.RoomSvc.CanRequestMovieAs(ctx, userID, claims.GuestID, claims.Role, roomID)
}

// handleGetMoviePermission 返回房间当前的点片权限，房间内可读即可
func (s *Server) handleGetMoviePermission(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	if !s.requireRoomRead(w, r, roomID) {
		return
	}
	rm, err := s.Rooms.FindByRoomID(r.Context(), roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			httpx.NotFound(w, "房间不存在")
			return
		}
		httpx.InternalError(w, "GET /rooms/:roomId/movie-permission", err)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "permission": moviePermissionOf(rm.MoviePermission)})
}

// handleUpdateMoviePermission 修改房间点片权限，仅 root/房主
func (s *Server) handleUpdateMoviePermission(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	rm, ok := s.requireRoomControlMsg(w, r, roomID, "PUT /rooms/:roomId/movie-permission", "无权限：仅 root 或房间创建者可修改点片权限")
	if !ok {
		return
	}
	var body moviePermissionBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体格式无效")
		return
	}
	perm, ok := room.ApplyMoviePermissionUpdate(moviePermissionOf(rm.MoviePermission), room.MoviePermissionUpdate{
		AllowMembers: body.AllowMembers,
		UserID:       body.UserID,
		GuestID:      body.GuestID,
		Allowed:      body.Allowed,
	})
	if !ok {
		httpx.BadRequest(w, "参数无效")
		return
	}
	encoded, err := json.Marshal(perm)
	if err != nil {
		httpx.InternalError(w, "PUT /rooms/:roomId/movie-permission", err)
		return
	}
	if err := s.Rooms.SetMoviePermission(r.Context(), roomID, string(encoded)); err != nil {
		httpx.InternalError(w, "PUT /rooms/:roomId/movie-permission", err)
		return
	}
	s.Bus.EmitRoom(roomID, realtime.EventMoviePermissionChanged, map[string]any{
		"roomId":     roomID,
		"permission": perm,
	})
	httpx.OK(w, map[string]any{"success": true, "permission": perm})
}

// movieBody 是新增/更新影片的入参
//
// 指针类型用来区分「没传」与「传了零值」；三个 JSON 列用 RawMessage，
// 因为更新时 null 表示清空、缺失表示不动，指针分不出这两者
type movieBody struct {
	URL               *string         `json:"url"`
	Title             *string         `json:"title"`
	Cover             *string         `json:"cover"`
	Source            *string         `json:"source"`
	AudioURL          *string         `json:"audioUrl"`
	Format            *string         `json:"format"`
	VideoCodec        *string         `json:"videoCodec"`
	AudioCodec        *string         `json:"audioCodec"`
	Duration          *float64        `json:"duration"`
	Cid               *int64          `json:"cid"`
	CurrentQn         *int64          `json:"currentQn"`
	AcceptQuality     json.RawMessage `json:"acceptQuality"`
	Pages             json.RawMessage `json:"pages"`
	CurrentPage       *int64          `json:"currentPage"`
	ServerURL         *string         `json:"serverUrl"`
	SourceMountID     json.RawMessage `json:"sourceMountId"`
	Path              *string         `json:"path"`
	Username          *string         `json:"username"`
	Password          *string         `json:"password"`
	DirectLink        *bool           `json:"directLink"`
	ServerProxy       *bool           `json:"serverProxy"`
	WasmEngine        *bool           `json:"wasmEngine"`
	PlaysvideoEnabled *bool           `json:"playsvideoEnabled"`
	CliOnly           *bool           `json:"cliOnly"`
	MultiVersion      *bool           `json:"multiVersion"`
	SourceMeta        json.RawMessage `json:"sourceMeta"`
	Order             *int64          `json:"order"`
}

func (b movieBody) sourceType() string {
	if b.Source == nil {
		return ""
	}
	return strings.ToLower(*b.Source)
}

func (s *Server) handleListMovies(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	if !s.requireRoomRead(w, r, roomID) {
		return
	}
	movies, err := s.Movies.ListByRoom(r.Context(), roomID)
	if err != nil {
		httpx.InternalError(w, "GET /movies", err)
		return
	}
	out := make([]movieDTO, 0, len(movies))
	for _, m := range movies {
		out = append(out, s.authorizedMovieDTO(m))
	}
	httpx.OK(w, map[string]any{"success": true, "movies": out})
}

func (s *Server) handleCreateMovie(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	rm, err := s.Rooms.FindByRoomID(r.Context(), roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			httpx.NotFound(w, "房间不存在")
			return
		}
		httpx.InternalError(w, "POST /movies", err)
		return
	}
	claims := auth.ClaimsFrom(r.Context())
	// root/房主恒允许；其余人需房间开启点片权限，默认关闭
	if !canControlRoom(claims, rm) && !s.canRequestMovie(r.Context(), claims, roomID) {
		httpx.Forbidden(w, "无权限：房主未允许你点片")
		return
	}
	var body movieBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体格式无效")
		return
	}
	if body.URL == nil || strings.TrimSpace(*body.URL) == "" ||
		body.Title == nil || strings.TrimSpace(*body.Title) == "" {
		httpx.BadRequest(w, "url 和 title 为必填项")
		return
	}

	var selectedMount *int64
	if body.SourceMountID != nil && string(body.SourceMountID) != "null" {
		id, ok := parseRawPositiveID(body.SourceMountID)
		if !ok {
			httpx.BadRequest(w, "无效的 sourceMountId")
			return
		}
		selectedMount = &id
	}

	directLink := body.DirectLink != nil && *body.DirectLink

	playsvideo := body.PlaysvideoEnabled == nil || *body.PlaysvideoEnabled

	created, err := s.Movies.Create(r.Context(), roomID, store.MovieInput{
		URL:               *body.URL,
		Title:             *body.Title,
		Cover:             body.Cover,
		Source:            body.Source,
		AudioURL:          body.AudioURL,
		Format:            body.Format,
		VideoCodec:        body.VideoCodec,
		AudioCodec:        body.AudioCodec,
		Duration:          body.Duration,
		Cid:               body.Cid,
		CurrentQn:         body.CurrentQn,
		AcceptQuality:     body.AcceptQuality,
		Pages:             body.Pages,
		CurrentPage:       body.CurrentPage,
		ServerURL:         body.ServerURL,
		SourceMountID:     selectedMount,
		Path:              body.Path,
		Username:          body.Username,
		Password:          body.Password,
		DirectLink:        directLink,
		ServerProxy:       body.ServerProxy != nil && *body.ServerProxy,
		WasmEngine:        body.WasmEngine != nil && *body.WasmEngine,
		PlaysVideoEnabled: playsvideo,
		MultiVersion:      body.MultiVersion != nil && *body.MultiVersion,
		SourceMeta:        body.SourceMeta,
	}, claims.UserID)
	if err != nil {
		if errors.Is(err, store.ErrLocalFileShare) {
			httpx.Forbidden(w, err.Error())
			return
		}
		if errors.Is(err, store.ErrInvalidSourceMount) || errors.Is(err, store.ErrInvalidMovieInput) {
			httpx.BadRequest(w, err.Error())
			return
		}
		httpx.InternalError(w, "POST /movies", err)
		return
	}
	s.broadcastMovieList(r.Context(), roomID)
	httpx.JSON(w, http.StatusCreated, map[string]any{"success": true, "movie": s.authorizedMovieDTO(created)})
}

func (s *Server) handleUpdateMovie(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	if _, ok := s.requireRoomControl(w, r, roomID, "PUT /movies/:movieId"); !ok {
		return
	}
	movieID, ok := parseIDParam(w, r.PathValue("movieId"), "movieId")
	if !ok {
		return
	}
	var body movieBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体格式无效")
		return
	}

	patch := store.MoviePatch{
		URL:                  body.URL,
		Title:                body.Title,
		Cover:                body.Cover,
		Order:                body.Order,
		Source:               body.Source,
		AudioURL:             body.AudioURL,
		Format:               body.Format,
		VideoCodec:           body.VideoCodec,
		AudioCodec:           body.AudioCodec,
		Duration:             body.Duration,
		Cid:                  body.Cid,
		CurrentQn:            body.CurrentQn,
		AcceptQuality:        body.AcceptQuality,
		Pages:                body.Pages,
		CurrentPage:          body.CurrentPage,
		ServerURL:            body.ServerURL,
		Path:                 body.Path,
		Username:             body.Username,
		Password:             body.Password,
		DirectLink:           body.DirectLink,
		ServerProxy:          body.ServerProxy,
		WasmEngine:           body.WasmEngine,
		PlaysVideoEnabled:    body.PlaysvideoEnabled,
		CLIOnly:              body.CliOnly,
		MultiVersion:         body.MultiVersion,
		SourceMeta:           body.SourceMeta,
		SourceMountIDTouched: body.SourceMountID != nil,
	}
	if body.SourceMountID != nil && string(body.SourceMountID) != "null" {
		id, valid := parseRawPositiveID(body.SourceMountID)
		if !valid {
			httpx.BadRequest(w, "无效的 sourceMountId")
			return
		}
		patch.SourceMountID = &id
	}
	updated, err := s.Movies.Update(r.Context(), roomID, movieID, patch, auth.ClaimsFrom(r.Context()).UserID)
	if err != nil {
		if errors.Is(err, store.ErrLocalFileShare) {
			httpx.Forbidden(w, err.Error())
			return
		}
		if errors.Is(err, store.ErrInvalidSourceMount) {
			httpx.BadRequest(w, err.Error())
			return
		}
		if errors.Is(err, store.ErrMovieNotFound) {
			httpx.NotFound(w, "影片不存在")
			return
		}
		httpx.InternalError(w, "PUT /movies/:movieId", err)
		return
	}
	// 立即失效流解析缓存，否则 30s 内 /stream 仍拿旧凭证打旧地址
	s.Stream.Invalidate(movieID)
	s.broadcastMovieList(r.Context(), roomID)
	httpx.OK(w, map[string]any{"success": true, "movie": s.authorizedMovieDTO(updated)})
}

func (s *Server) handleDeleteMovie(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	if _, ok := s.requireRoomControl(w, r, roomID, "DELETE /movies/:movieId"); !ok {
		return
	}
	movieID, ok := parseIDParam(w, r.PathValue("movieId"), "movieId")
	if !ok {
		return
	}
	deleted, err := s.Movies.Delete(r.Context(), roomID, movieID)
	if err != nil {
		httpx.InternalError(w, "DELETE /movies/:movieId", err)
		return
	}
	if !deleted {
		httpx.NotFound(w, "影片不存在")
		return
	}
	s.Stream.Invalidate(movieID)
	s.broadcastMovieList(r.Context(), roomID)
	httpx.OK(w, map[string]any{"success": true})
}

func (s *Server) handleClearMovies(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	if _, ok := s.requireRoomControl(w, r, roomID, "DELETE /movies"); !ok {
		return
	}
	removed, err := s.Movies.ClearRoom(r.Context(), roomID)
	if err != nil {
		httpx.InternalError(w, "DELETE /movies", err)
		return
	}
	s.Stream.Clear()
	s.broadcastMovieList(r.Context(), roomID)
	httpx.OK(w, map[string]any{"success": true, "removed": removed})
}

func (s *Server) handleReorderMovies(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	if _, ok := s.requireRoomControl(w, r, roomID, "POST /movies/reorder"); !ok {
		return
	}
	var body struct {
		Orders     []store.MovieOrder `json:"orders"`
		OrderedIDs []int64            `json:"orderedIds"`
	}
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体格式无效")
		return
	}
	// 接受两种格式：orderedIds（前端 roomStore.reorderMovies 用的）与 orders（显式指定 order 值）
	var orders []store.MovieOrder
	if body.Orders != nil {
		orders = body.Orders
	} else if body.OrderedIDs != nil {
		orders = make([]store.MovieOrder, 0, len(body.OrderedIDs))
		for i, id := range body.OrderedIDs {
			orders = append(orders, store.MovieOrder{ID: id, Order: int64(i)})
		}
	} else {
		httpx.BadRequest(w, "orders/orderedIds 必须是数组")
		return
	}
	if err := s.Movies.Reorder(r.Context(), roomID, orders); err != nil {
		httpx.InternalError(w, "POST /movies/reorder", err)
		return
	}
	s.broadcastMovieList(r.Context(), roomID)
	httpx.OK(w, map[string]any{"success": true})
}

// broadcastMovieList 在影片写操作后把最新列表推给房间
//
// 前端只监听 movie-list 事件，少了这一步接口仍返 200，但观众端列表要刷新页面才更新
func (s *Server) broadcastMovieList(ctx context.Context, roomID string) {
	if s.RoomSvc == nil {
		return
	}
	if err := s.RoomSvc.BroadcastMovieList(ctx, roomID); err != nil {
		log.Printf("[movies] 广播影片列表失败 %s: %v", roomID, err)
	}
}

// parseIDParam 解析正整数路径参数，失败时已写好 400 响应
func parseIDParam(w http.ResponseWriter, raw, name string) (int64, bool) {
	var id int64
	if _, err := fmt.Sscan(raw, &id); err != nil || id <= 0 {
		httpx.BadRequest(w, name+" 无效")
		return 0, false
	}
	return id, true
}

func parseRawPositiveID(raw json.RawMessage) (int64, bool) {
	var id int64
	if json.Unmarshal(raw, &id) == nil {
		return id, id > 0
	}
	var text string
	if json.Unmarshal(raw, &text) != nil {
		return 0, false
	}
	_, err := fmt.Sscan(text, &id)
	return id, err == nil && id > 0 && fmt.Sprint(id) == text
}
