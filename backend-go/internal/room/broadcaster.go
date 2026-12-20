package room

import (
	"context"
	"log"
	"sync"
	"time"
)

// 定时器周期
const (
	// serverHeartbeatInterval 是 sync-heartbeat / server-heartbeat 的广播间隔
	// 房主侧心跳同为 2s，两条并存：房主那条是本地播放器状态，服务器那条是推算值，房主掉线后观众靠它继续播
	serverHeartbeatInterval = 2 * time.Second
	// cleanupInterval 是陈旧缓存清理的周期
	cleanupInterval = 30 * time.Second
	// hostOnlineCacheTTL 是房主在线判定的缓存时长，避免每 2s 每房间查一次 session 表
	hostOnlineCacheTTL = 5 * time.Second
)

// serverHeartbeatPayload 是 server-heartbeat 的载荷（字段顺序即下发顺序）
// RoomID 只在 server-heartbeat 里有：sync-heartbeat 是音乐侧共用的统一协议，带 roomId 会让两条协议分叉
type serverHeartbeatPayload struct {
	RoomID     string    `json:"roomId"`
	State      *Playback `json:"state"`
	HostOnline bool      `json:"hostOnline"`
	// Hostless 表示房间已进入无主持（房主超过宽限期未回），进度完全由服务器驱动
	Hostless bool `json:"hostless,omitempty"`
}

// syncHeartbeatPayload 是 sync-heartbeat 的载荷
// Source 恒为 "server"，客户端据此区分房主心跳与服务器心跳
type syncHeartbeatPayload struct {
	RoomID     string    `json:"roomId"`
	Source     string    `json:"source"`
	State      *Playback `json:"state"`
	HostOnline bool      `json:"hostOnline"`
	Hostless   bool      `json:"hostless,omitempty"`
}

type hostOnlineEntry struct {
	online bool
	at     time.Time
}

// Broadcaster 是服务器周期心跳与缓存清理的定时器
// 房主断开后观众进度只能由服务器推算下发，否则房主心跳超时 6s 后观众会暂停
type Broadcaster struct {
	svc    *Service
	logger *log.Logger

	stopOnce sync.Once
	stopCh   chan struct{}
	wg       sync.WaitGroup

	hostMu  sync.Mutex
	hosts   map[string]hostOnlineEntry
	streams map[string]bool
}

// NewBroadcaster 构造广播器。需显式 Start 才会开始计时
func NewBroadcaster(svc *Service, logger *log.Logger) *Broadcaster {
	if logger == nil {
		logger = log.Default()
	}
	return &Broadcaster{
		svc:     svc,
		logger:  logger,
		stopCh:  make(chan struct{}),
		hosts:   make(map[string]hostOnlineEntry),
		streams: make(map[string]bool),
	}
}

// Start 启动三个定时器（心跳 2s / 清理 30s / 悬浮层合并 100ms）。重复调用无副作用
func (b *Broadcaster) Start() {
	if b == nil || b.svc == nil {
		return
	}
	b.wg.Add(3)
	go b.loop(serverHeartbeatInterval, b.broadcastAll)
	go b.loop(cleanupInterval, b.cleanupOnce)
	// 悬浮层指针按 100ms 合并成一条 patch 下发；逐帧广播会让 internal/sio
	// 对每个观众同步写 socket，一个慢客户端就能拖住整个房间
	go b.loop(live2dFlushInterval, b.svc.FlushLive2D)
}

// Stop 停止定时器并等待在途的一轮结束
func (b *Broadcaster) Stop() {
	if b == nil {
		return
	}
	b.stopOnce.Do(func() { close(b.stopCh) })
	b.wg.Wait()
}

// loop 按固定间隔调用 fn 直到 Stop
// 用 ticker 而非 time.AfterFunc 递归：后者每次重新分配定时器，且 Stop 与回调之间有竞态
func (b *Broadcaster) loop(interval time.Duration, fn func()) {
	defer b.wg.Done()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-b.stopCh:
			return
		case <-ticker.C:
			fn()
		}
	}
}

// broadcastAll 遍历所有有播放状态的房间，下发推算后的进度
func (b *Broadcaster) broadcastAll() {
	hub := b.svc.Hub
	if hub == nil {
		return
	}
	b.broadcastStreamPresence()
	for _, roomID := range b.svc.Playback.ActiveRoomIDs() {
		// 房间里没人就不用序列化，也不按房主在线跳过：服务器心跳是观众进度的
		// 唯一权威来源，房主在线时也要发，否则两条进度会在观众端打架
		if hub.MemberCount(roomID) == 0 {
			continue
		}

		ctx, cancel := handlerCtx()
		state, err := b.svc.Playback.Advanced(ctx, roomID)
		cancel()
		if err != nil || state == nil {
			continue
		}

		hostOnline := b.isHostOnlineCached(roomID)
		hostless := b.svc.IsHostless(roomID)

		hub.EmitRoom(roomID, "server-heartbeat", serverHeartbeatPayload{
			RoomID:     roomID,
			State:      state,
			HostOnline: hostOnline,
			Hostless:   hostless,
		})
		hub.EmitRoom(roomID, "sync-heartbeat", syncHeartbeatPayload{
			RoomID:     roomID,
			Source:     "server",
			State:      state,
			HostOnline: hostOnline,
			Hostless:   hostless,
		})
	}
}

// isHostOnlineCached 查询房主是否在线（5s 缓存）
// 查询失败按离线处理，观众端进入自主控制模式
func (b *Broadcaster) isHostOnlineCached(roomID string) bool {
	now := time.Now()

	b.hostMu.Lock()
	if e, ok := b.hosts[roomID]; ok && now.Sub(e.at) < hostOnlineCacheTTL {
		b.hostMu.Unlock()
		return e.online
	}
	b.hostMu.Unlock()

	ctx, cancel := handlerCtx()
	defer cancel()
	online, err := b.svc.IsSharerOnline(ctx, roomID)
	if err != nil {
		online = false
	}

	b.hostMu.Lock()
	b.hosts[roomID] = hostOnlineEntry{online: online, at: now}
	b.hostMu.Unlock()
	return online
}

// cleanupOnce 清理陈旧缓存：播放记忆与房间运行时状态
// 顺序不能反：房间状态要靠「还有没有播放记忆」判断是否该留，反过来永远清不掉
func (b *Broadcaster) cleanupOnce() {
	ctx, cancel := context.WithTimeout(context.Background(), cleanupInterval)
	defer cancel()

	b.svc.Playback.CleanupStaleCache(ctx, b.keepPlaybackCache)
	b.svc.CleanupStaleStates(b.hostSocketOnline)
	b.pruneHostCache()
}

// keepPlaybackCache 判断播放记忆是否仍被使用，返回 true 表示本轮清理必须跳过
//
// 房主掉线转无主持后观众仍靠服务器时间轴继续看：期间没有房主活动、房主 socket 也离线，
// 只按 UpdatedAt 判定陈旧会把整个房间的进度删掉，因此房间里还有人、有重连/无主持定时器、
// 或房主在线时一律保留
func (b *Broadcaster) keepPlaybackCache(roomID string) bool {
	if b.hostSocketOnline(roomID) {
		return true
	}
	if b.svc.Hub != nil && b.svc.Hub.MemberCount(roomID) > 0 {
		return true
	}
	if b.svc.HasReconnectTimer(roomID) || b.svc.IsHostless(roomID) {
		return true
	}
	return false
}

// pruneHostCache 清掉已无播放记忆房间的在线判定缓存，避免重启/关房后 map 缓慢泄漏
func (b *Broadcaster) pruneHostCache() {
	active := make(map[string]bool)
	for _, roomID := range b.svc.Playback.ActiveRoomIDs() {
		active[roomID] = true
	}
	b.hostMu.Lock()
	for roomID := range b.hosts {
		if !active[roomID] {
			delete(b.hosts, roomID)
		}
	}
	b.hostMu.Unlock()
}

// hostSocketOnline 判断缓存里的 hostSocketId 那条连接是否还在线
// 与 isHostOnlineCached 不同：后者查 session 表判断谁是房主，这里只查连接存活
// 清理必须用后者，后端重启后从 DB 恢复的 hostSocketId 早已失效
func (b *Broadcaster) hostSocketOnline(roomID string) bool {
	if b.svc.Hub == nil {
		return false
	}
	return b.svc.Playback.IsHostOnline(roomID, b.svc.Hub.Connected)
}

// CleanupStaleStates 清理不再有主人的房间运行时状态
// 判据是房主连接不在且没有播放记忆
func (s *Service) CleanupStaleStates(isHostOnline func(roomID string) bool) {
	if isHostOnline == nil {
		isHostOnline = func(string) bool { return false }
	}

	// 先在锁外判定再回锁删除：isHostOnline 会读播放记忆（另一把锁）与连接表，
	// 持锁调用等于把两把锁串起来，容易和广播路径形成环
	s.mu.Lock()
	ids := make([]string, 0, len(s.states))
	for roomID := range s.states {
		ids = append(ids, roomID)
	}
	s.mu.Unlock()

	for _, roomID := range ids {
		// 房主在线、还有播放记忆、无主持/重连定时器，或房间里还有观众时都不能清运行时状态，
		// 否则正在被服务器时钟驱动的房间会丢掉影片列表与 currentMovieId
		if isHostOnline(roomID) || s.Playback.HasCache(roomID) ||
			s.IsHostless(roomID) || s.HasReconnectTimer(roomID) ||
			(s.Hub != nil && s.Hub.MemberCount(roomID) > 0) {
			continue
		}
		ctx, cancel := handlerCtx()
		room, err := s.Rooms.FindByRoomID(ctx, roomID)
		cancel()
		if err != nil || s.IsStreamPublishing(room) ||
			(s.tracksStreamPresence(room) && s.HasReconnectTimer(roomID)) {
			continue
		}
		s.Delete(roomID)
		s.CancelReconnectTimer(roomID)
	}
}
