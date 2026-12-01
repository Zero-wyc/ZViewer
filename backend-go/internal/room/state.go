package room

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"sync"
	"time"

	"zviewer/backend/internal/nms"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/voicertc"
)

// HostReconnectGrace 是房主断线后的重连宽限期，超时后按「自动删除无人房间」开关决定是否关闭
// 它决定观众能在无房主状态下停留多久，改动需同步前端文案
const HostReconnectGrace = 10 * time.Minute

// StreamPushService separates media availability from a specific live publisher.
type StreamPushService interface {
	Available() bool
	TracksPublishing() bool
	IsPublishing(streamKey string) bool
}

// Hub 是实时层暴露给房间业务的能力子集，编码上线由 internal/sio 负责
type Hub interface {
	// EmitRoom 向房间内所有连接广播
	EmitRoom(roomID, event string, payload any)
	// 向房间内除指定连接外的所有连接广播
	EmitRoomExcept(roomID, exceptSocketID, event string, payload any)
	// EmitRoomExceptNoArgs 是零参数版本：payload 传 nil 会编成 [null]，客户端拿到 null 而非 undefined
	EmitRoomExceptNoArgs(roomID, exceptSocketID, event string)
	// EmitRoomNoArgs 是 EmitRoom 的零参数版本，原因同上
	EmitRoomNoArgs(roomID, event string)
	// EmitTo 只推给指定连接（对应 `io.to(socket.id).emit()`）
	EmitTo(socketID, event string, payload any)
	// EmitGlobal 向所有连接广播，由前端按用户名过滤；CLI 代理与房间无关，只能全局通知
	EmitGlobal(event string, payload any)
	// SocketIDs 返回房间内所有在线连接 ID
	SocketIDs(roomID string) []string
	// MemberCount 返回房间内连接数。心跳据此跳过空房间，避免空转序列化
	MemberCount(roomID string) int
	// Connected 判断连接是否仍在线
	Connected(socketID string) bool
	// Leave 让连接退出房间（保持连接本身不断开）
	Leave(socketID, roomID string)
	// Join 让另一条连接加入房间（审批通过时房主替观众加）
	Join(socketID, roomID string)
	// Disconnect 断开连接（对应 `socket.disconnect(true)`）
	Disconnect(socketID string)
	// SocketData 读取连接上的身份数据（userId、username、role），连接已断开时返回 nil
	SocketData(socketID string) map[string]any
	// DeleteSocketData 清除连接上的某个 data 键（拒绝审批时清 pendingRoomId）
	DeleteSocketData(socketID, key string)
	// SetSocketData 写入连接上的 data 键，目前只用于用户名回填缓存
	SetSocketData(socketID, key string, value any)
}

// RuntimeState 是房间的运行时状态（重启即丢失，DB 才是事实源）
type RuntimeState struct {
	// Movies 是当前影片列表，用 any 承载：DTO 由 api 层定义，房间层只负责按原样广播
	Movies []any
	// MovieIDs 与 Movies 一一对应，供 play-movie 判定影片是否还在列表里，房间层不能 import api
	MovieIDs []int64
	// CurrentMovieID 当前播放的影片 ID（int64 或 nil）
	CurrentMovieID any
	// Playback 是房主最近一次广播的播放状态
	Playback *Playback
	// Subtitle 是整份字幕状态（旧协议，原样缓存），仅为兼容旧客户端保留
	// 新版前端用 SubtitleSettings 与 SubtitleTracks
	Subtitle any
	// SubtitleSettings 是字幕的标量设置（开关、轨道号、字号、偏移、描边），几百字节
	SubtitleSettings any
	// SubtitleTracks 是字幕轨道内容（cues 与 ASS 源文本），可能上百 KB，只在轨道变化时更新
	SubtitleTracks any
}

// Service 是房间业务的中枢：运行时状态、重连定时器、会话与权限
// 单例，handler 与 REST 共用同一份内存状态
type Service struct {
	DB        *sql.DB
	Rooms     *store.Rooms
	Sessions  *store.Sessions
	Settings  *store.Settings
	MovieRepo *store.Movies
	Comments  *store.Comments
	Metas     *store.Metas
	Users     *store.Users
	Playback  *PlaybackMemory
	Hub       Hub
	Logger    *log.Logger

	// MusicQueue / Music 是一起听的队列仓储与播放基线
	MusicQueue *store.MusicQueue
	Music      *MusicMemory

	// NMS reports media availability and per-stream publishing activity.
	NMS StreamPushService

	voiceRTC *voicertc.Service

	// movieLister 由 api 层注入（DTO 定义在那边）
	movieLister MovieLister

	// live2dModelExists 由 api 层注入，room 包不感知 uploads 目录布局
	live2dModelExists Live2DModelChecker

	// onRoomClosed 是房间关闭时的外部回调（Piik 房间回收等），装配期由 main 挂上
	onRoomClosed []func(roomID string)

	mu              sync.Mutex
	states          map[string]*RuntimeState
	timers          map[string]*time.Timer
	streamOfflineAt map[string]time.Time

	// live2d 是房间悬浮层的高频状态，每客户端 15Hz 上报指针
	// 独立锁与生命周期，不参与 RuntimeState 序列化，也不进 DB
	live2d *live2dStore

	// admitMu 串行化「人数校验 + 插入会话」，避免并发进房时超员
	admitMu sync.Mutex
	perm    *permCache

	// guestMods 记录游客房管（roomID 到 socketId 集合）：游客 userId 恒为 0，只能按连接记账
	guestModsMu sync.RWMutex
	guestMods   map[string]map[string]struct{}
}

// Deps 是房间服务的依赖集合，用结构体避免位置传参出错
type Deps struct {
	DB       *sql.DB
	Rooms    *store.Rooms
	Sessions *store.Sessions
	Settings *store.Settings
	Movies   *store.Movies
	Comments *store.Comments
	Metas    *store.Metas
	Users    *store.Users
	Playback *PlaybackMemory
	Hub      Hub
	Logger   *log.Logger
	// Music 是一起听的播放基线（内存与 DB），装配时必须提供，否则一起听事件会空指针
	Music *MusicMemory
	// NMS 是 OBS 推流服务的可用性探测器，不传时按环境变量构造
	NMS StreamPushService
	// VoiceRTC 是语音控制面（自建 SFU）。不传时语音不可用（媒体端口没起来）
	VoiceRTC *voicertc.Service
}

// NewService 构造房间服务
func NewService(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = log.Default()
	}
	if deps.NMS == nil {
		deps.NMS = nms.New(nms.ConfigFromEnv())
	}
	svc := &Service{
		DB:        deps.DB,
		Rooms:     deps.Rooms,
		Sessions:  deps.Sessions,
		Settings:  deps.Settings,
		MovieRepo: deps.Movies,
		Comments:  deps.Comments,
		Metas:     deps.Metas,
		Users:     deps.Users,
		Playback:  deps.Playback,
		Hub:       deps.Hub,
		Logger:    logger,

		MusicQueue: store.NewMusicQueue(deps.DB),
		Music:      deps.Music,
		NMS:        deps.NMS,

		states:          make(map[string]*RuntimeState),
		timers:          make(map[string]*time.Timer),
		streamOfflineAt: make(map[string]time.Time),
		perm:            newPermCache(),
		live2d:          newLive2DStore(),
	}
	svc.voiceRTC = deps.VoiceRTC
	return svc
}

// OnRoomClosed 注册房间关闭回调。只在装配期调用，不加锁
func (s *Service) OnRoomClosed(fn func(roomID string)) {
	if fn != nil {
		s.onRoomClosed = append(s.onRoomClosed, fn)
	}
}

func (s *Service) notifyRoomClosed(roomID string) {
	for _, fn := range s.onRoomClosed {
		fn(roomID)
	}
}

// State 返回房间运行时状态的快照，不存在时创建空状态
func (s *Service) State(roomID string) *RuntimeState {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.stateLocked(roomID)
	cp := *st
	cp.Movies = append([]any{}, st.Movies...)
	cp.MovieIDs = append([]int64{}, st.MovieIDs...)
	if st.Playback != nil {
		cp.Playback = st.Playback.clone()
	}
	return &cp
}

// stateLocked 返回可变的房间条目，调用方须一直持有 s.mu 直到读写结束
func (s *Service) stateLocked(roomID string) *RuntimeState {
	st := s.states[roomID]
	if st == nil {
		// 初始化为空切片而非 nil：nil 会序列化成 null，前端按数组处理
		st = &RuntimeState{Movies: []any{}}
		s.states[roomID] = st
	}
	return st
}

// SetMovies 覆盖影片列表与 id 集合，传 nil 按空列表处理，避免广播出 movies: null
func (s *Service) SetMovies(roomID string, movies []any, ids []int64) {
	if movies == nil {
		movies = []any{}
	}
	if ids == nil {
		ids = []int64{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.stateLocked(roomID)
	st.Movies = append([]any{}, movies...)
	st.MovieIDs = append([]int64{}, ids...)
}

// Movies 返回当前影片列表（永不为 nil）
func (s *Service) Movies(roomID string) []any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.states[roomID]; st != nil && st.Movies != nil {
		return append([]any{}, st.Movies...)
	}
	return []any{}
}

// MovieIDs 返回当前影片列表的 id 集合（永不为 nil）
func (s *Service) MovieIDs(roomID string) []int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.states[roomID]; st != nil && st.MovieIDs != nil {
		return append([]int64{}, st.MovieIDs...)
	}
	return []int64{}
}

// SetCurrentMovie 设置当前播放影片（传 nil 表示清空）
func (s *Service) SetCurrentMovie(roomID string, movieID any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stateLocked(roomID).CurrentMovieID = movieID
}

// CurrentMovieID 返回当前播放影片 ID（无则为 nil）
func (s *Service) CurrentMovieID(roomID string) any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.states[roomID]; st != nil {
		return st.CurrentMovieID
	}
	return nil
}

// SetPlayback 缓存房主广播的播放状态
func (s *Service) SetPlayback(roomID string, p *Playback) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p != nil {
		p = p.clone()
	}
	s.stateLocked(roomID).Playback = p
}

// GetPlayback 返回缓存的播放状态（未推算）
func (s *Service) GetPlayback(roomID string) *Playback {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.states[roomID]; st != nil && st.Playback != nil {
		return st.Playback.clone()
	}
	return nil
}

// SetSubtitle 缓存房主最近一次广播的字幕状态
func (s *Service) SetSubtitle(roomID string, subtitle any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stateLocked(roomID).Subtitle = subtitle
}

// SetSubtitleSettings 缓存字幕的标量设置（小包，随设置变更频繁更新）
func (s *Service) SetSubtitleSettings(roomID string, settings any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stateLocked(roomID).SubtitleSettings = settings
}

// SubtitleSettings 返回缓存的字幕设置
func (s *Service) SubtitleSettings(roomID string) any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.states[roomID]; st != nil {
		return st.SubtitleSettings
	}
	return nil
}

// SetSubtitleTracks 缓存字幕轨道内容（大包，仅轨道变化时更新）
func (s *Service) SetSubtitleTracks(roomID string, tracks any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stateLocked(roomID).SubtitleTracks = tracks
}

// SubtitleTracks 返回缓存的字幕轨道内容
func (s *Service) SubtitleTracks(roomID string) any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.states[roomID]; st != nil {
		return st.SubtitleTracks
	}
	return nil
}

// Subtitle 返回缓存的字幕状态
func (s *Service) Subtitle(roomID string) any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.states[roomID]; st != nil {
		return st.Subtitle
	}
	return nil
}

// Delete 清除房间运行时状态
func (s *Service) Delete(roomID string) {
	s.mu.Lock()
	delete(s.states, roomID)
	delete(s.streamOfflineAt, roomID)
	s.mu.Unlock()

	// live2d 状态不在 states 里，房间删除时必须一并清掉
	if s.live2d != nil {
		s.live2d.DeleteRoom(roomID)
	}
}

// HasState 判断房间是否还留着运行时状态（不创建）
func (s *Service) HasState(roomID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.states[roomID]
	return ok
}

// StartReconnectTimer 启动房主重连定时器，会先取消已有的避免重复关闭
func (s *Service) StartReconnectTimer(roomID string, fn func()) {
	s.startReconnectTimer(roomID, HostReconnectGrace, fn)
}

func (s *Service) startReconnectTimer(roomID string, delay time.Duration, fn func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if previous := s.timers[roomID]; previous != nil {
		previous.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		s.mu.Lock()
		if s.timers[roomID] != timer {
			s.mu.Unlock()
			return
		}
		delete(s.timers, roomID)
		s.mu.Unlock()
		fn()
	})
	s.timers[roomID] = timer
}

// CancelReconnectTimer 取消房主重连定时器
func (s *Service) CancelReconnectTimer(roomID string) {
	s.mu.Lock()
	timer := s.timers[roomID]
	delete(s.timers, roomID)
	s.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
}

// HasReconnectTimer 判断是否有待触发的重连定时器
func (s *Service) HasReconnectTimer(roomID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.timers[roomID]
	return ok
}

// IsStreamPublishing reports a live OBS source without granting host permissions.
func (s *Service) IsStreamPublishing(room *store.Room) bool {
	return room != nil && room.Status == "active" && room.Mode == "screen-share" &&
		room.ShareMethod == "stream-push" && room.StreamKey != nil &&
		s.NMS != nil && s.NMS.IsPublishing(*room.StreamKey)
}

func (s *Service) startHostReconnectTimer(roomID, socketID string) {
	s.startHostReconnectTimerAfter(roomID, socketID, HostReconnectGrace)
}

func (s *Service) startHostReconnectTimerAfter(roomID, socketID string, delay time.Duration) {
	s.startReconnectTimer(roomID, delay, func() {
		ctx, cancel := handlerCtx()
		defer cancel()
		s.CloseAfterHostGrace(ctx, s.Settings, roomID, socketID)
	})
}

func (s *Service) hostControlDisconnected(ctx context.Context, roomID, socketID string) {
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil || !s.IsStreamPublishing(room) {
		if s.tracksStreamPresence(room) {
			s.noteStreamOffline(roomID)
		}
		if s.Hub != nil {
			s.Hub.EmitRoom(roomID, "host-disconnected", map[string]any{"roomId": roomID})
		}
	}
	s.startHostReconnectTimer(roomID, socketID)
}

// CloseAfterHostGrace 是重连定时器回调，按「自动删除无人房间」开关决定是否关闭
// 开关关闭时房间保留，观众可继续停留；读设置失败按关闭处理
func (s *Service) CloseAfterHostGrace(ctx context.Context, settings *store.Settings, roomID, sharerSocketID string) {
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if errors.Is(err, store.ErrRoomNotFound) || (err == nil && (room == nil || room.Status != "active")) {
		return
	}
	if err != nil {
		s.logf("[room] 读取房间失败，延后关闭 %s: %v", roomID, err)
		s.startHostReconnectTimer(roomID, sharerSocketID)
		return
	}
	sharer, err := s.Sharer(ctx, roomID)
	if err != nil {
		s.logf("[room] 读取房主失败，延后关闭 %s: %v", roomID, err)
		s.startHostReconnectTimer(roomID, sharerSocketID)
		return
	}
	if sharer != nil && (s.Hub == nil || s.Hub.Connected(sharer.SocketID)) {
		return
	}
	// OBS publishes independently of the browser. Keep checking so a later
	// stopped or stale stream still returns to the normal room cleanup path.
	if s.IsStreamPublishing(room) {
		s.clearStreamOffline(roomID)
		s.startHostReconnectTimer(roomID, sharerSocketID)
		return
	}
	if s.tracksStreamPresence(room) {
		// An old browser timer may fire before the next media-status heartbeat.
		// Always give a newly offline source its own complete reconnect window.
		offlineAt := s.noteStreamOffline(roomID)
		if remaining := HostReconnectGrace - time.Since(offlineAt); remaining > 0 {
			s.startHostReconnectTimerAfter(roomID, sharerSocketID, remaining)
			return
		}
	}
	if room.Mode == "screen-share" && room.ShareMethod == "stream-push" && s.Hub != nil {
		s.Hub.EmitRoom(roomID, "host-disconnected", map[string]any{"roomId": roomID})
	}
	if settings != nil {
		cfg, err := settings.Get(ctx)
		if err != nil {
			s.Logger.Printf("[room] 读取设置失败，按默认关闭房间 %s: %v", roomID, err)
		} else if !cfg.AutoDeleteInactiveRooms {
			s.Logger.Printf("[room] 自动删除无人房间已关闭，保留房间 %s", roomID)
			return
		}
	}
	if err := s.CloseAndNotify(ctx, roomID, sharerSocketID); err != nil {
		s.Logger.Printf("[room] 关闭房间 %s 失败: %v", roomID, err)
	}
}

// CloseAndNotify 关闭房间并通知成员，顺序不能改：先落库 status=closed，再广播 room-closed，最后踢人
// 顺序错则客户端收不到关闭事件，会停在播放页
func (s *Service) CloseAndNotify(ctx context.Context, roomID, sharerSocketID string) error {
	if err := s.Rooms.SetStatus(ctx, roomID, "closed"); err != nil {
		return err
	}
	if _, err := s.Sessions.EndByRoom(ctx, roomID); err != nil {
		return err
	}
	// 房间关闭后所有 sharer session 都已结束，缓存必须整体失效
	s.perm.invalidate("", roomID)

	if s.Hub != nil {
		s.Hub.EmitRoom(roomID, "room-closed", map[string]any{"roomId": roomID})
	}

	// 外部资源随房间一起收掉：Piik 房间挂在桥接层内存里，不 Release 要等空房超时
	// 同 ID 房间重开时还会撞上旧房间码
	s.notifyRoomClosed(roomID)
	s.dropVoiceRTCRoom(roomID)

	s.Delete(roomID)
	s.CancelReconnectTimer(roomID)

	if err := s.Playback.Clear(ctx, roomID); err != nil {
		s.Logger.Printf("[room] 清理播放记忆失败 %s: %v", roomID, err)
	}
	// 一起听的内存缓存与 music_playback_states 一起清，否则同 ID 房间再进来会接着上一首播
	// 队列条目属于删房间的级联范围，软关闭不动
	if s.Music != nil {
		s.Music.Clear(ctx, roomID)
	} else if _, err := s.DB.ExecContext(ctx,
		`DELETE FROM "music_playback_states" WHERE "roomId" = ?`, roomID); err != nil {
		s.Logger.Printf("[room] 清理音乐播放状态失败 %s: %v", roomID, err)
	}

	if s.Hub == nil {
		return nil
	}
	for _, id := range s.Hub.SocketIDs(roomID) {
		if id == sharerSocketID {
			continue
		}
		s.Hub.Leave(id, roomID)
		s.Hub.Disconnect(id)
	}
	return nil
}

// permCache 是 isRoomHost 与 isInRoom 的 5 秒结果缓存
// 心跳每 2s 一次，缓存必须在踢出、session 结束、房间关闭时立即失效
type permCache struct {
	mu      sync.Mutex
	entries map[string]permEntry
}

type permEntry struct {
	ok      bool
	expires time.Time
}

const (
	permCacheTTL   = 5 * time.Second
	permCacheLimit = 1000
)

func newPermCache() *permCache {
	return &permCache{entries: make(map[string]permEntry)}
}

func permKey(socketID, roomID, method string) string {
	return socketID + ":" + roomID + ":" + method
}

func (c *permCache) get(key string) (bool, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok {
		return false, false
	}
	if time.Now().After(e.expires) {
		delete(c.entries, key)
		return false, false
	}
	return e.ok, true
}

func (c *permCache) set(key string, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// socketId 维度的旧条目断连后不会再被读到，惰性过期清不掉
	// 超限时先清过期，仍超限则整体清空（5s TTL 下重建成本可忽略）
	if len(c.entries) >= permCacheLimit {
		now := time.Now()
		for k, v := range c.entries {
			if now.After(v.expires) {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= permCacheLimit {
			c.entries = make(map[string]permEntry)
		}
	}
	c.entries[key] = permEntry{ok: ok, expires: time.Now().Add(permCacheTTL)}
}

// invalidate 按 socketID / roomID 失效缓存（两者都为空时清空全部）
func (c *permCache) invalidate(socketID, roomID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if socketID != "" && roomID != "" {
		for _, m := range []string{"isRoomHost", "isInRoom", "isRoomModerator"} {
			delete(c.entries, permKey(socketID, roomID, m))
		}
		return
	}
	if socketID == "" && roomID == "" {
		c.entries = make(map[string]permEntry)
		return
	}
	for k := range c.entries {
		// key 形如 socketId:roomId:method，两侧都不含冒号：socket id 是 base64url，roomId 是 8 位字母数字
		parts := splitPermKey(k)
		if socketID != "" {
			if parts[0] == socketID {
				delete(c.entries, k)
			}
			continue
		}
		if parts[1] == roomID {
			delete(c.entries, k)
		}
	}
}

func splitPermKey(key string) [3]string {
	var out [3]string
	idx := 0
	start := 0
	for i := 0; i < len(key) && idx < 2; i++ {
		if key[i] == ':' {
			out[idx] = key[start:i]
			start = i + 1
			idx++
		}
	}
	out[idx] = key[start:]
	return out
}

// InvalidatePermission 供 handler 在 session 变化后主动失效缓存
func (s *Service) InvalidatePermission(socketID, roomID string) {
	s.perm.invalidate(socketID, roomID)
}

// errRoomIDExhausted 表示连续 20 次生成的房间号都被占用，直接报错而非无限重试
var errRoomIDExhausted = errors.New("生成房间号失败：连续碰撞")
