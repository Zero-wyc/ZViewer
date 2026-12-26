package room

import (
	"context"
	"encoding/json"
	"errors"
	"math"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
)

// 播放控制与心跳事件
//
// 转发出去的是客户端原始 JSON：重新序列化会把 SyncStateDto 里没有的字段
// （hostSocketId、updatedAt、currentMovieId）补出去，前端拿到的 state 形状就变了
// 只有写进播放记忆那一步才解析成 Playback

// IsWatchTogetherRoom 判断房间存在、status 为 active 且模式为 watch-together
// 只判 mode 会让已关闭的房间继续接受播放同步
func (s *Service) IsWatchTogetherRoom(ctx context.Context, roomID string) (bool, error) {
	if roomID == "" {
		return false, nil
	}
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			return false, nil
		}
		return false, err
	}
	return room.Status == "active" && room.Mode == "watch-together", nil
}

type syncStatePayload struct {
	RoomID   string          `json:"roomId"`
	State    json.RawMessage `json:"state"`
	Seq      json.RawMessage `json:"seq"`
	ClientTs int64           `json:"clientTs"`
	// Force 表示房主显式强制同步（「同步进度」按钮），旁路服务器漂移容差重设锚点
	Force bool `json:"force"`
}

type syncStateBroadcast struct {
	State json.RawMessage `json:"state,omitempty"`
	Seq   json.RawMessage `json:"seq,omitempty"`
	Force bool            `json:"force,omitempty"`
}

func (s *Service) bindPlaybackSync(sc *sio.Socket) {
	sc.On("watch-together-state", func(args []json.RawMessage, ack func(...any)) {
		s.handleWatchTogetherState(sc, args, ack)
	})
	sc.On("watch-together-request-state", func(args []json.RawMessage, ack func(...any)) {
		s.handleWatchTogetherRequestState(sc, args, ack)
	})
	sc.On("watch-together-control", func(args []json.RawMessage, ack func(...any)) {
		s.handleWatchTogetherControl(sc, args, ack)
	})
	sc.On("watch-together-check-status", func(args []json.RawMessage, ack func(...any)) {
		s.handleWatchTogetherCheckStatus(sc, args, ack)
	})
	sc.On("host-heartbeat", func(args []json.RawMessage, ack func(...any)) {
		s.handleHostHeartbeat(sc, args, ack)
	})
}

func (s *Service) handleWatchTogetherState(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[syncStatePayload](args)

	if !s.requireHost(ctx, ack, sc, payload.RoomID, "无权限同步") {
		return
	}
	if ok, err := s.IsWatchTogetherRoom(ctx, payload.RoomID); err != nil || !ok {
		ackFail(ack, "当前房间模式不支持同步播放")
		return
	}

	var state Playback
	if len(payload.State) == 0 {
		ackFail(ack, "同步失败")
		return
	}
	if err := json.Unmarshal(payload.State, &state); err != nil {
		// 解析失败说明载荷已坏，落库只会写进一条空状态
		s.Logger.Printf("[watch-together-state] 解析 state 失败: %v", err)
		ackFail(ack, "同步失败")
		return
	}

	// 房主上报的是「采样」，不是权威值：只有意图变化、大跳变或显式强制同步才重设服务器锚点，
	// 正常播放中的缓冲/掉帧噪声不会把服务器时钟拽偏
	if _, err := s.Playback.ApplyHostSample(ctx, payload.RoomID, state, sc.ID, payload.ClientTs, s.currentMovieID(payload.RoomID), payload.Force); err != nil {
		s.Logger.Printf("[watch-together-state] 写入播放状态失败: %v", err)
		ackFail(ack, "同步失败")
		return
	}

	// 广播服务器时间轴而不是房主原文：房主允许与服务器有 MaxHostDriftBeforeRebase 的偏差，
	// 原样转发会把这个偏差复制给所有观众。其余字段（源、字幕、hostCliEnabled）保持不变
	s.emitRoomExcept(sc, payload.RoomID, "watch-together-state", syncStateBroadcast{
		State: s.serverTimelineState(ctx, payload.RoomID, payload.State),
		Seq:   payload.Seq,
		Force: payload.Force,
	})
	ackOK(ack, nil)
}

// serverTimelineState 用服务器推算值覆盖房主上报里的时间字段，其余字段（源地址、字幕、
// hostCliEnabled、清晰度等）原样保留
//
// 任何一步失败都退回原文：宁可让观众看到房主的时间，也不要因为一处格式问题断了整条同步
func (s *Service) serverTimelineState(ctx context.Context, roomID string, raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	advanced, err := s.Playback.Advanced(ctx, roomID)
	if err != nil || advanced == nil {
		return raw
	}
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return raw
	}
	obj["currentTime"] = advanced.CurrentTime
	obj["isPlaying"] = advanced.IsPlaying
	obj["playbackRate"] = advanced.PlaybackRate
	obj["updatedAt"] = advanced.UpdatedAt
	// 房主连接标识对观众没有意义，留着会被误当成「房主换了连接」
	delete(obj, "hostSocketId")
	out, err := json.Marshal(obj)
	if err != nil {
		return raw
	}
	return out
}

type roomPayload struct {
	RoomID string `json:"roomId"`
}

func (s *Service) handleWatchTogetherRequestState(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[roomPayload](args)

	if !s.requireInRoom(ctx, ack, sc, payload.RoomID, "不在该房间中") {
		return
	}

	state, err := s.Playback.Advanced(ctx, payload.RoomID)
	if errors.Is(err, ErrNoPlayback) {
		// 房间还没有播放状态，只有房主能响应补发；定向发给房主，避免全房观众收无意义事件
		if s.Hub != nil {
			if sharer, serr := s.Sharer(ctx, payload.RoomID); serr == nil && sharer != nil &&
				s.Hub.Connected(sharer.SocketID) {
				s.Hub.EmitTo(sharer.SocketID, "watch-together-request-state", nil)
			}
		}
		// data 必须是显式 null，前端据此区分没数据与字段缺失
		// AckResponse 的 Data 带 omitempty 表达不了，这里直接给 map
		ackRaw(ack, map[string]any{"success": true, "data": nil})
		return
	}
	if err != nil {
		s.Logger.Printf("[watch-together-request-state] 读取播放状态失败: %v", err)
		ackFail(ack, "请求失败")
		return
	}

	hostOnline, onlineErr := s.IsSharerOnline(ctx, payload.RoomID)
	if onlineErr != nil {
		s.Logger.Printf("[watch-together-request-state] 查询房主在线状态失败: %v", onlineErr)
	}

	ackOK(ack, map[string]any{
		"state":      state,
		"serverTs":   nowMillis(),
		"hostOnline": hostOnline,
	})
}

type syncControlPayload struct {
	RoomID   string   `json:"roomId"`
	Action   string   `json:"action"`
	Value    *float64 `json:"value"`
	ClientTs int64    `json:"clientTs"`
}

type syncControlBroadcast struct {
	Action   string   `json:"action"`
	Value    *float64 `json:"value,omitempty"`
	ServerTs int64    `json:"serverTs"`
}

func (s *Service) handleWatchTogetherControl(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[syncControlPayload](args)

	if !s.requireHost(ctx, ack, sc, payload.RoomID, "无权限控制") {
		return
	}
	if ok, err := s.IsWatchTogetherRoom(ctx, payload.RoomID); err != nil || !ok {
		ackFail(ack, "当前房间模式不支持同步播放")
		return
	}
	// 白名单 + 参数校验前置：非法动作既不能广播给观众，也不能触发任何时间轴写入
	if !validControlAction(payload.Action) {
		ackFail(ack, "不支持的控制指令")
		return
	}
	switch payload.Action {
	case "seek":
		if !validNumber(payload.Value) || *payload.Value < 0 {
			ackFail(ack, "无效的跳转位置")
			return
		}
	case "rate":
		if !validNumber(payload.Value) || *payload.Value <= 0 {
			ackFail(ack, "无效的播放倍速")
			return
		}
	}

	// 先广播再落库：等数据库往返完再发，观众端会明显滞后于房主
	s.emitRoomExcept(sc, payload.RoomID, "watch-together-control", syncControlBroadcast{
		Action:   payload.Action,
		Value:    payload.Value,
		ServerTs: nowMillis(),
	})

	if err := s.applyControlToPlayback(ctx, payload.RoomID, payload.Action, payload.Value, sc.ID, payload.ClientTs); err != nil {
		s.Logger.Printf("[watch-together-control] 更新播放状态失败: %v", err)
		ackFail(ack, "控制失败")
		return
	}
	ackOK(ack, nil)
}

// applyControlToPlayback 把控制指令应用到持久化播放状态
//
// 补偿方式与 synctv 一致：play 取推算值后再补在途推进，pause 凝固在推算值不补偿
// seek 不改变 isPlaying，rate 先推算当前进度再换倍速
//
// 这里已做显式补偿，末尾的 SetPlayback 不能再传 clientTs，否则延迟被补两次
func (s *Service) applyControlToPlayback(
	ctx context.Context,
	roomID, action string,
	value *float64,
	hostSocketID string,
	clientTs int64,
) error {
	current, err := s.Playback.Raw(ctx, roomID)
	if errors.Is(err, ErrNoPlayback) {
		// 房主还没广播过完整状态，没有基线可改；指令已广播出去
		return nil
	}
	if err != nil {
		return err
	}

	next := *current
	// 起点统一取服务器推算值：任何合法动作都必须从当前实际进度出发，不能拿旧锚点回写
	if adv, err := s.Playback.Advanced(ctx, roomID); err == nil && adv != nil {
		next.CurrentTime = adv.CurrentTime
	}

	switch action {
	case "play":
		next.IsPlaying = true
		next.CurrentTime = CompensateTransportDelay(TransportDelayParams{
			CurrentTime:  next.CurrentTime,
			ClientTs:     clientTs,
			PlaybackRate: next.PlaybackRate,
			IsPlaying:    true,
		})
	case "pause":
		next.IsPlaying = false
	case "seek":
		if !validNumber(value) || *value < 0 {
			return nil
		}
		next.CurrentTime = CompensateTransportDelay(TransportDelayParams{
			CurrentTime:  *value,
			ClientTs:     clientTs,
			PlaybackRate: next.PlaybackRate,
			IsPlaying:    next.IsPlaying,
		})
	case "rate":
		if !validNumber(value) || *value <= 0 {
			return nil
		}
		next.PlaybackRate = normalizePlaybackRate(*value)
	default:
		// 未知动作不写库：否则会把 UpdatedAt 刷新成当前时间而 CurrentTime 仍是旧值，进度凭空倒退
		return nil
	}

	return s.Playback.SetPlayback(ctx, roomID, next, hostSocketID, 0, s.currentMovieID(roomID))
}

func validControlAction(action string) bool {
	switch action {
	case "play", "pause", "seek", "rate":
		return true
	default:
		return false
	}
}

type checkStatusPayload struct {
	RoomID       string  `json:"roomId"`
	CurrentTime  float64 `json:"currentTime"`
	IsPlaying    bool    `json:"isPlaying"`
	PlaybackRate float64 `json:"playbackRate"`
	ClientTs     int64   `json:"clientTs"`
}

func (s *Service) handleWatchTogetherCheckStatus(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[checkStatusPayload](args)

	if !s.requireInRoom(ctx, ack, sc, payload.RoomID, "不在该房间中") {
		return
	}

	serverTs := nowMillis()
	serverState, err := s.Playback.Advanced(ctx, payload.RoomID)
	if errors.Is(err, ErrNoPlayback) {
		ackOK(ack, map[string]any{"needsSync": false, "serverTs": serverTs})
		return
	}
	if err != nil {
		s.Logger.Printf("[watch-together-check-status] 读取播放状态失败: %v", err)
		ackFail(ack, "自检失败")
		return
	}

	needsSync := NeedsProgressSync(NeedsProgressSyncParams{
		ClientCurrentTime:  payload.CurrentTime,
		ClientIsPlaying:    payload.IsPlaying,
		ClientPlaybackRate: payload.PlaybackRate,
		ClientTs:           payload.ClientTs,
		ServerCurrentTime:  serverState.CurrentTime,
		ServerIsPlaying:    serverState.IsPlaying,
	})
	if needsSync {
		ackOK(ack, map[string]any{
			"needsSync": true,
			"state":     serverState,
			"serverTs":  serverTs,
		})
		return
	}
	ackOK(ack, map[string]any{"needsSync": false, "serverTs": serverTs})
}

type heartbeatPayload struct {
	RoomID       string  `json:"roomId"`
	CurrentTime  float64 `json:"currentTime"`
	IsPlaying    bool    `json:"isPlaying"`
	PlaybackRate float64 `json:"playbackRate"`
	Suppressed   *bool   `json:"suppressed"`
	ClientTs     int64   `json:"clientTs"`
}

// heartbeatBroadcast 同时用于 host-heartbeat（兼容老客户端）与 sync-heartbeat
// 两者字段相同，后者多一个 source
type heartbeatBroadcast struct {
	Source       string  `json:"source,omitempty"`
	CurrentTime  float64 `json:"currentTime"`
	IsPlaying    bool    `json:"isPlaying"`
	PlaybackRate float64 `json:"playbackRate"`
	Suppressed   *bool   `json:"suppressed,omitempty"`
}

func (s *Service) handleHostHeartbeat(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[heartbeatPayload](args)

	// 心跳不校验房间模式：screen-share 下房主同样要发，漏转发会让观众 6 秒后误报离线
	if !s.requireHost(ctx, ack, sc, payload.RoomID, "无权限发送心跳") {
		return
	}

	// 同步合并而不是开协程：连接内事件原本按顺序执行，另起协程会让旧心跳晚到后覆盖新暂停/seek。
	// 内存合并很便宜，只有节流窗口到了才落盘一次
	if err := s.Playback.ApplyHostHeartbeat(ctx, payload.RoomID, HostHeartbeat{
		CurrentTime:  payload.CurrentTime,
		IsPlaying:    payload.IsPlaying,
		PlaybackRate: payload.PlaybackRate,
		Suppressed:   payload.Suppressed != nil && *payload.Suppressed,
	}, payload.ClientTs); err != nil {
		s.Logger.Printf("[host-heartbeat] 合并心跳失败: %v", err)
	}

	s.emitRoomExcept(sc, payload.RoomID, "host-heartbeat", heartbeatBroadcast{
		CurrentTime:  payload.CurrentTime,
		IsPlaying:    payload.IsPlaying,
		PlaybackRate: payload.PlaybackRate,
		Suppressed:   payload.Suppressed,
	})
	s.emitRoomExcept(sc, payload.RoomID, "sync-heartbeat", heartbeatBroadcast{
		Source:       "host",
		CurrentTime:  payload.CurrentTime,
		IsPlaying:    payload.IsPlaying,
		PlaybackRate: payload.PlaybackRate,
		Suppressed:   payload.Suppressed,
	})
	ackOK(ack, nil)
}

// requireHost 判定当前连接是该房间的活跃房主，不满足时给出指定文案
func (s *Service) requireHost(ctx context.Context, ack func(...any), sc *sio.Socket, roomID, denyMessage string) bool {
	ok, err := s.IsRoomHost(ctx, sc.ID, roomID)
	if err != nil {
		s.Logger.Printf("[room] 房主判定失败 %s: %v", roomID, err)
		ackFail(ack, denyMessage)
		return false
	}
	if !ok {
		ackFail(ack, denyMessage)
		return false
	}
	return true
}

// requireInRoom 判定当前连接在这个房间里
func (s *Service) requireInRoom(ctx context.Context, ack func(...any), sc *sio.Socket, roomID, denyMessage string) bool {
	ok, err := s.IsInRoom(ctx, sc.ID, roomID)
	if err != nil {
		s.Logger.Printf("[room] 在房判定失败 %s: %v", roomID, err)
		ackFail(ack, denyMessage)
		return false
	}
	if !ok {
		ackFail(ack, denyMessage)
		return false
	}
	return true
}

// emitRoomExcept 广播给房间内除发送者外的连接
func (s *Service) emitRoomExcept(sc *sio.Socket, roomID, event string, payload any) {
	if s.Hub == nil || roomID == "" {
		return
	}
	s.Hub.EmitRoomExcept(roomID, sc.ID, event, payload)
}

// currentMovieID 取运行时状态里的当前影片 ID
func (s *Service) currentMovieID(roomID string) *int64 {
	v := s.CurrentMovieID(roomID)
	if v == nil {
		return nil
	}
	id, ok := asInt64(v)
	if !ok {
		return nil
	}
	return &id
}

func validNumber(v *float64) bool {
	if v == nil {
		return false
	}
	return !math.IsNaN(*v) && !math.IsInf(*v, 0)
}
