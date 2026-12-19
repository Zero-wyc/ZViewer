// Package proxy 负责上游转发与影片流凭证解析
package proxy

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	"zviewer/backend/internal/store"
)

// StreamError 是影片流解析失败的业务错误
//
// Code 取 NOT_FOUND / NO_SERVER，挂载源的 handlers 按 code 分流 HTTP 文案
type StreamError struct {
	Message string
	Code    string
	Status  int
	// FromCache 表示命中「影片不存在」熔断缓存，调用方据此静默日志，
	// 避免观众端自动重试刷爆日志
	FromCache bool
}

func (e *StreamError) Error() string { return e.Message }

// 熔断与缓存的时间参数
const (
	notFoundTTL    = 30 * time.Second
	movieStreamTTL = 30 * time.Second
	movieStreamCap = 500
)

// ResolvedMovieStream 是 /stream 代理所需的全部上下文
type ResolvedMovieStream struct {
	Movie *store.Movie
	Mount *store.Mount
	// 有显式挂载时使用其当前凭证；无 sourceMountId 的旧记录优先用影片自身凭证
	Username string
	Password string
}

// StreamResolver 把 movieId 解析成可用的上游凭证
//
// notFound 缓存 30s 快速失败，streams 缓存 30s / 500 条，减少每个 Range 请求的 DB 查询
// 变更影片或挂载后必须调 Invalidate，否则切源后最多 30 秒仍在用旧凭证
type StreamResolver struct {
	Movies *store.Movies
	Rooms  *store.Rooms
	Mounts *store.Mounts

	mu       sync.Mutex
	streams  map[int64]streamEntry
	notFound map[int64]time.Time
}

type streamEntry struct {
	value  *ResolvedMovieStream
	expire time.Time
}

// NewStreamResolver 构造解析器
func NewStreamResolver(movies *store.Movies, rooms *store.Rooms, mounts *store.Mounts) *StreamResolver {
	return &StreamResolver{
		Movies:   movies,
		Rooms:    rooms,
		Mounts:   mounts,
		streams:  make(map[int64]streamEntry, 64),
		notFound: make(map[int64]time.Time, 16),
	}
}

// Invalidate 清除单个影片的缓存，影片更新或删除后调用
func (r *StreamResolver) Invalidate(movieID int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.streams, movieID)
	delete(r.notFound, movieID)
}

// InvalidateMount 清除锚定到指定挂载的影片解析缓存
//
// 挂载凭证/端口/地址变更后必须调用，否则 30s 内 /stream 仍用旧快照；
// 按锚定 ID 精确清理由调用方在挂载保存/删除时触发
func (r *StreamResolver) InvalidateMount(mountID int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, e := range r.streams {
		if e.value.Movie.SourceMountID != nil && *e.value.Movie.SourceMountID == mountID {
			delete(r.streams, id)
		}
	}
}

// Clear 清空全部缓存，房间影片被清空后调用
func (r *StreamResolver) Clear() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.streams = make(map[int64]streamEntry, 64)
	r.notFound = make(map[int64]time.Time, 16)
}

// NormalizeServerURL 供调用方在按 serverUrl 匹配挂载前规范化
//
// movie.serverUrl 存用户原始输入，挂载表里是补了 /dav 的规范地址，
// 不 normalize 会匹配落空，表现为「影片配了密码却提示未授权」
type ResolveOptions struct {
	NormalizeServerURL func(string) string
}

// Resolve 解析影片流所需的 Movie 与凭证
//
// 挂载优先取 movie.sourceMountId；没有时按 serverUrl + source + 房间房主匹配
func (r *StreamResolver) Resolve(ctx context.Context, movieID int64, source string, opts *ResolveOptions) (*ResolvedMovieStream, error) {
	now := time.Now()

	r.mu.Lock()
	if at, ok := r.notFound[movieID]; ok && now.Sub(at) < notFoundTTL {
		r.mu.Unlock()
		return nil, &StreamError{Message: "影片不存在", Code: "NOT_FOUND", Status: http.StatusNotFound, FromCache: true}
	}
	if e, ok := r.streams[movieID]; ok && now.Before(e.expire) {
		r.mu.Unlock()
		return e.value, nil
	}
	r.mu.Unlock()

	movie, err := r.Movies.FindByID(ctx, movieID)
	if err != nil {
		if errors.Is(err, store.ErrMovieNotFound) {
			r.mu.Lock()
			r.notFound[movieID] = now
			r.pruneLocked(now)
			r.mu.Unlock()
			return nil, &StreamError{Message: "影片不存在", Code: "NOT_FOUND", Status: http.StatusNotFound}
		}
		return nil, err
	}
	return r.resolveFromMovie(ctx, movie, source, opts, now)
}

// ResolveMovie 复用调用方已读取并完成房间鉴权的影片记录。
//
// /stream 每个 Range 都会先走 requireMovieReadAccess 取到 movie，再进这里；
// 复用该记录可省掉一次按 movieId 的重复查库，缓存语义与 Resolve 完全一致
func (r *StreamResolver) ResolveMovie(ctx context.Context, movie *store.Movie, source string, opts *ResolveOptions) (*ResolvedMovieStream, error) {
	now := time.Now()
	r.mu.Lock()
	if e, ok := r.streams[movie.ID]; ok && now.Before(e.expire) {
		r.mu.Unlock()
		// 缓存只复用挂载与凭证解析；影片字段以调用方本次读到的记录为准
		copyResolved := *e.value
		copyResolved.Movie = movie
		return &copyResolved, nil
	}
	r.mu.Unlock()
	return r.resolveFromMovie(ctx, movie, source, opts, now)
}

// resolveFromMovie 由已加载的影片记录解析挂载与凭证并写入缓存
func (r *StreamResolver) resolveFromMovie(
	ctx context.Context,
	movie *store.Movie,
	source string,
	opts *ResolveOptions,
	now time.Time,
) (*ResolvedMovieStream, error) {
	if movie.ServerURL == nil || *movie.ServerURL == "" || movie.Path == nil || *movie.Path == "" {
		return nil, &StreamError{Message: "该影片未挂载服务器信息", Code: "NO_SERVER", Status: http.StatusBadRequest}
	}

	var mount *store.Mount
	if movie.SourceMountID != nil {
		m, err := r.Mounts.FindByID(ctx, *movie.SourceMountID, source)
		if errors.Is(err, store.ErrMountNotFound) {
			return nil, &StreamError{Message: "指定挂载已删除，请重新选择挂载", Code: "MOUNT_NOT_FOUND", Status: http.StatusNotFound}
		}
		if err != nil {
			return nil, err
		}
		mount = m
	}
	if mount == nil && movie.SourceMountID == nil {
		target := *movie.ServerURL
		if opts != nil && opts.NormalizeServerURL != nil {
			target = opts.NormalizeServerURL(target)
		}
		room, roomErr := r.Rooms.FindByRoomID(ctx, movie.RoomID)
		if roomErr == nil && room.OwnerUserID != nil && *room.OwnerUserID > 0 {
			if m, err := r.Mounts.FindByRoomOwner(ctx, *room.OwnerUserID, target, source); err == nil {
				mount = m
			}
		}
	}

	username := ""
	if movie.Username != nil {
		username = *movie.Username
	}
	password := ""
	if movie.Password != nil {
		password = *movie.Password
	}
	if mount != nil {
		if (movie.SourceMountID != nil || username == "") && mount.Username != nil {
			username = *mount.Username
		}
		if (movie.SourceMountID != nil || password == "") && mount.Password != nil {
			password = *mount.Password
		}
	}

	resolved := &ResolvedMovieStream{Movie: movie, Mount: mount, Username: username, Password: password}
	r.mu.Lock()
	r.streams[movie.ID] = streamEntry{value: resolved, expire: now.Add(movieStreamTTL)}
	r.pruneLocked(now)
	r.mu.Unlock()
	return resolved, nil
}

// pruneLocked 清理过期条目；调用方必须持有 mu
func (r *StreamResolver) pruneLocked(now time.Time) {
	for id, at := range r.notFound {
		if now.Sub(at) >= notFoundTTL {
			delete(r.notFound, id)
		}
	}
	for id, e := range r.streams {
		if now.After(e.expire) {
			delete(r.streams, id)
		}
	}
	// 超容量时淘汰过期时间最早的条目：每个条目 30s 内都会过期，不存在长期热数据
	for len(r.streams) > movieStreamCap {
		var oldestID int64
		var oldest time.Time
		first := true
		for id, e := range r.streams {
			if first || e.expire.Before(oldest) {
				oldestID, oldest, first = id, e.expire, false
			}
		}
		delete(r.streams, oldestID)
	}
}

// MovieIDFromRequest 从 query 或路径里取 movieId
func MovieIDFromRequest(r *http.Request) (int64, error) {
	raw := r.URL.Query().Get("movieId")
	if raw == "" {
		raw = r.PathValue("movieId")
	}
	if raw == "" {
		return 0, fmt.Errorf("movieId 参数无效")
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("movieId 参数无效")
	}
	return id, nil
}
