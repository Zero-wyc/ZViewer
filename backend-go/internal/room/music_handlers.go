package room

import (
	"context"
	"encoding/json"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
)

// 一起听的 11 个上行事件，事件名与字段名与前端 useListenTogether.ts 对齐，不可改动
//
// 队列：music:queue-upsert（append 或 afterCurrent 插到当前曲目之后）、music:queue-remove、
// music:queue-reorder、music:queue-clear
// 队列广播：music:queue-changed 下发完整队列，按 order 升序
// 状态：music:sync-state 写基线后转发，music:host-heartbeat 每 2s 合并基线（10s 节流落盘）
// 纠偏：music:check-status 观众 10s 自检，±10s 容差，ack 回权威状态
// 控制：music:control-request 只转给房主，music:control-response 定向回申请者，music:sync-ack 只转给房主
// 查询：music:get-state 返回队列与最新状态，附 serverTs 与 hostOnline
//
// 权限：房主控制、观众观看、房管可管队列、观众控制需申请

// musicControlActions 是合法的控制申请动作，与前端 MusicControlRequest 对齐
//
// addQueue 带 item 载荷；seek 带 positionSec；playItem 带 item 载荷并按 key 匹配切歌
var musicControlActions = map[string]struct{}{
	"pause": {}, "play": {}, "next": {}, "prev": {},
	"addQueue": {}, "seek": {}, "playItem": {},
}

// musicQueueItemPayload 是队列条目的广播结构，addedBy 已解析成用户名
//
// biliBvid 与 biliCid 用指针加 omitempty：非 B站 条目整键消失，下发 null 会让前端多一种形态
// recommended 恒存在
type musicQueueItemPayload struct {
	ID          int64   `json:"id"`
	RoomID      string  `json:"roomId"`
	SongID      int64   `json:"songId"`
	Name        string  `json:"name"`
	Artist      string  `json:"artist"`
	Album       string  `json:"album"`
	Cover       string  `json:"cover"`
	DurationMs  int64   `json:"durationMs"`
	VIP         bool    `json:"vip"`
	Order       int64   `json:"order"`
	AddedBy     string  `json:"addedBy"`
	BiliBvid    *string `json:"biliBvid,omitempty"`
	BiliCid     *int64  `json:"biliCid,omitempty"`
	Recommended bool    `json:"recommended"`
}

// musicQueueChangedPayload 是 music:queue-changed 的载荷
type musicQueueChangedPayload struct {
	RoomID string                  `json:"roomId"`
	Items  []musicQueueItemPayload `json:"items"`
}

// musicGetStateOK 是 music:get-state 的成功应答
//
// 不能用 AckResponse：get-state 把字段摊在顶层，且 syncState 为 null 时键必须存在
type musicGetStateOK struct {
	Success    bool                    `json:"success"`
	Queue      []musicQueueItemPayload `json:"queue"`
	SyncState  *MusicSyncState         `json:"syncState"`
	ServerTs   int64                   `json:"serverTs"`
	HostOnline bool                    `json:"hostOnline"`
}

// musicCheckStatusData 是 music:check-status 的 data 载荷
type musicCheckStatusData struct {
	NeedsSync bool            `json:"needsSync"`
	ServerTs  int64           `json:"serverTs"`
	State     *MusicSyncState `json:"state,omitempty"`
}

// musicCheckStatusAck 是 music:check-status 的应答，成功时带 data
type musicCheckStatusAck struct {
	Success bool                  `json:"success"`
	Message string                `json:"message,omitempty"`
	Data    *musicCheckStatusData `json:"data,omitempty"`
}

// musicUpsertItem 是 queue-upsert 与 control-request 携带的歌曲元数据
//
// 用指针区分缺失与零值：durationMs 与 vip 缺任一即判「歌曲信息不完整」，值类型会把缺失放行
type musicUpsertItem struct {
	SongID      *int64   `json:"songId"`
	Name        *string  `json:"name"`
	Artist      *string  `json:"artist"`
	Album       *string  `json:"album"`
	Cover       *string  `json:"cover"`
	DurationMs  *float64 `json:"durationMs"`
	VIP         *bool    `json:"vip"`
	BiliBvid    *string  `json:"biliBvid"`
	BiliCid     *int64   `json:"biliCid"`
	Recommended *bool    `json:"recommended"`
}

// musicBvidPattern 是 B站 BV 号，与前端 /^BV[0-9A-Za-z]{10}$/ 一致
var musicBvidPattern = regexp.MustCompile(`^BV[0-9A-Za-z]{10}$`)

// musicDigitsPattern 校验 sourceId 的后半段 cid
var musicDigitsPattern = regexp.MustCompile(`^\d+$`)

// valid 判断歌曲元数据是否完整
//
// 网易云条目要求 songId 为正整数；B站 条目改为要求 biliCid 为正整数，songId 可为 0
func (it *musicUpsertItem) valid() bool {
	if it == nil || it.Name == nil || *it.Name == "" || it.Artist == nil ||
		it.Album == nil || it.DurationMs == nil || it.VIP == nil {
		return false
	}
	if math.IsNaN(*it.DurationMs) || math.IsInf(*it.DurationMs, 0) || *it.DurationMs < 0 {
		return false
	}
	if it.BiliBvid != nil && musicBvidPattern.MatchString(*it.BiliBvid) {
		return it.BiliCid != nil && *it.BiliCid > 0
	}
	return it.SongID != nil && *it.SongID > 0
}

// biliSourceID 返回 B站 条目的 sourceId bvid:cid，非 B站 返回空串
func (it *musicUpsertItem) biliSourceID() string {
	if it == nil || it.BiliBvid == nil || !musicBvidPattern.MatchString(*it.BiliBvid) {
		return ""
	}
	cid := int64(0)
	if it.BiliCid != nil {
		cid = *it.BiliCid
	}
	return *it.BiliBvid + ":" + strconv.FormatInt(cid, 10)
}

// bindMusic 注册一起听的全部事件
func (s *Service) bindMusic(sc *sio.Socket) {
	sc.On("music:queue-upsert", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicQueueUpsert(sc, args, ack)
	})
	sc.On("music:queue-remove", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicQueueRemove(sc, args, ack)
	})
	sc.On("music:queue-clear", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicQueueClear(sc, args, ack)
	})
	sc.On("music:queue-reorder", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicQueueReorder(sc, args, ack)
	})
	sc.On("music:sync-state", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicSyncState(sc, args, ack)
	})
	sc.On("music:host-heartbeat", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicHostHeartbeat(sc, args, ack)
	})
	sc.On("music:check-status", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicCheckStatus(sc, args, ack)
	})
	sc.On("music:control-request", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicControlRequest(sc, args, ack)
	})
	sc.On("music:control-response", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicControlResponse(sc, args, ack)
	})
	sc.On("music:sync-ack", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicSyncAck(sc, args, ack)
	})
	sc.On("music:get-state", func(args []json.RawMessage, ack func(...any)) {
		s.handleMusicGetState(sc, args, ack)
	})
}

// musicLoadQueue 读取房间完整队列，按 order 升序，并删掉 songId<=0 且非 B站 的失效行
func (s *Service) musicLoadQueue(ctx context.Context, roomID string) ([]*store.MusicQueueItem, error) {
	items, err := s.MusicQueue.ListByRoom(ctx, roomID)
	if err != nil {
		return nil, err
	}
	stale := make([]int64, 0, 4)
	kept := make([]*store.MusicQueueItem, 0, len(items))
	for _, it := range items {
		if it.SongID <= 0 && it.Source != "bili" {
			stale = append(stale, it.ID)
			continue
		}
		kept = append(kept, it)
	}
	if len(stale) > 0 {
		if err := s.MusicQueue.DeleteStale(ctx, stale); err != nil {
			s.Logger.Printf("[music] 清理失效队列条目失败 room=%s: %v", roomID, err)
		}
	}
	return kept, nil
}

// musicQueuePayload 构建广播队列，addedBy 解析为用户名
func (s *Service) musicQueuePayload(ctx context.Context, roomID string) ([]musicQueueItemPayload, error) {
	items, err := s.musicLoadQueue(ctx, roomID)
	if err != nil {
		return nil, err
	}

	// 用户名批量查询，避免逐条查库
	ids := make([]int64, 0, len(items))
	seen := make(map[int64]struct{}, len(items))
	for _, it := range items {
		if it.AddedBy <= 0 {
			continue
		}
		if _, ok := seen[it.AddedBy]; ok {
			continue
		}
		seen[it.AddedBy] = struct{}{}
		ids = append(ids, it.AddedBy)
	}
	names := map[int64]string{}
	if len(ids) > 0 && s.Users != nil {
		got, err := s.Users.UsernamesByIDs(ctx, ids)
		if err != nil {
			// 解析失败不阻断队列下发，addedBy 走回退文案
			s.Logger.Printf("[music] 解析添加者用户名失败 room=%s: %v", roomID, err)
		} else {
			names = got
		}
	}

	out := make([]musicQueueItemPayload, 0, len(items))
	for _, it := range items {
		// 0 是游客；查不到的用户回退「用户#<id>」
		addedBy := "游客"
		if it.AddedBy > 0 {
			if name, ok := names[it.AddedBy]; ok {
				addedBy = name
			} else {
				addedBy = "用户#" + strconv.FormatInt(it.AddedBy, 10)
			}
		}

		row := musicQueueItemPayload{
			ID:          it.ID,
			RoomID:      it.RoomID,
			SongID:      it.SongID,
			Name:        it.Name,
			Artist:      it.Artist,
			Album:       it.Album,
			Cover:       portableMusicCover(derefString(it.Cover)),
			DurationMs:  it.DurationMs,
			VIP:         it.VIP,
			Order:       it.Order,
			AddedBy:     addedBy,
			Recommended: it.Recommended,
		}
		if it.Source == "bili" {
			bvid, cidStr := splitBiliSourceID(it.SourceID)
			row.BiliBvid = &bvid
			if musicDigitsPattern.MatchString(cidStr) {
				if cid, err := strconv.ParseInt(cidStr, 10, 64); err == nil {
					row.BiliCid = &cid
				}
			}
		}
		out = append(out, row)
	}
	return out, nil
}

// splitBiliSourceID 拆 "bvid:cid"，缺冒号时 cid 为空串
func splitBiliSourceID(sourceID *string) (string, string) {
	raw := derefString(sourceID)
	idx := strings.Index(raw, ":")
	if idx < 0 {
		return raw, ""
	}
	return raw[:idx], raw[idx+1:]
}

// musicBroadcastQueue 向全房间广播完整队列
func (s *Service) musicBroadcastQueue(ctx context.Context, roomID string) {
	items, err := s.musicQueuePayload(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[music] 构建队列失败 room=%s: %v", roomID, err)
		return
	}
	s.Hub.EmitRoom(roomID, "music:queue-changed", musicQueueChangedPayload{
		RoomID: roomID,
		Items:  items,
	})
}

// musicRoomID 从 payload 取 roomId，校验非空且发送者在该房间，失败时已 ack 并返回空串
func (s *Service) musicRoomID(sc *sio.Socket, raw map[string]json.RawMessage, ack func(...any)) string {
	roomID, ok := jsonStringField(raw, "roomId")
	if !ok || roomID == "" || !sc.InRoom(roomID) {
		ackFail(ack, "不在该房间中")
		return ""
	}
	return roomID
}

func (s *Service) handleMusicQueueUpsert(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}
	if !s.canPerform(ctx, ack, sc, roomID, "musicQueue", "无权限：没有队列管理权限") {
		return
	}

	var payload struct {
		Item         *musicUpsertItem `json:"item"`
		AfterCurrent bool             `json:"afterCurrent"`
	}
	if len(args) == 0 || json.Unmarshal(args[0], &payload) != nil || !payload.Item.valid() {
		ackFail(ack, "歌曲信息不完整")
		return
	}
	item := payload.Item

	items, err := s.musicLoadQueue(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[music:queue-upsert] 读取队列失败: %v", err)
		ackFail(ack, "添加歌曲失败")
		return
	}

	// 默认追加到队尾；afterCurrent 时按基线定位当前曲目，插到其后
	order := int64(1)
	if len(items) > 0 {
		order = items[len(items)-1].Order + 1
	}
	insertAfter := -1
	if payload.AfterCurrent {
		state, err := s.Music.GetRawState(ctx, roomID)
		if err != nil {
			s.Logger.Printf("[music:queue-upsert] 读取基线失败: %v", err)
		}
		insertAfter = musicFindCurrentIndex(items, state)
	}
	if insertAfter >= 0 {
		// 右移从当前条目的下一条开始：从自身开始会让它与新条目 order 相同，
		// 连续插入后整批平局，队列排序退化成 rowid 序
		moved := make([]store.MusicOrderPair, 0, len(items)-insertAfter)
		for i := insertAfter + 1; i < len(items); i++ {
			items[i].Order++
			moved = append(moved, store.MusicOrderPair{ID: items[i].ID, Order: items[i].Order})
		}
		if err := s.MusicQueue.SetOrders(ctx, moved); err != nil {
			s.Logger.Printf("[music:queue-upsert] 右移位次失败: %v", err)
			ackFail(ack, "添加歌曲失败")
			return
		}
		order = items[insertAfter].Order + 1
	}

	row := &store.MusicQueueItem{
		RoomID:     roomID,
		Source:     "ncm",
		Name:       derefString(item.Name),
		Artist:     derefString(item.Artist),
		Album:      derefString(item.Album),
		Cover:      item.Cover,
		DurationMs: int64(math.Round(derefFloat(item.DurationMs))),
		VIP:        item.VIP != nil && *item.VIP,
		Order:      order,
		AddedBy:    0,
		// 只有显式 true 才算推荐条目
		Recommended: item.Recommended != nil && *item.Recommended,
	}
	if item.SongID != nil {
		row.SongID = *item.SongID
	}
	if uid := socketUserID(sc); uid != nil {
		row.AddedBy = *uid
	}
	if sourceID := item.biliSourceID(); sourceID != "" {
		row.Source = "bili"
		row.SourceID = &sourceID
	}

	if row.Cover != nil {
		cover := portableMusicCover(*row.Cover)
		row.Cover = &cover
	}
	if _, err := s.MusicQueue.Insert(ctx, row); err != nil {
		s.Logger.Printf("[music:queue-upsert] 写入失败: %v", err)
		ackFail(ack, "添加歌曲失败")
		return
	}

	s.musicBroadcastQueue(ctx, roomID)
	ackOK(ack, nil)
}

// musicFindCurrentIndex 返回基线中当前曲目在队列的下标，-1 表示未找到
//
// bili: 开头按 sourceId 匹配，否则优先 trackSongId，缺失时从 ncm:<songId> 反解
func musicFindCurrentIndex(items []*store.MusicQueueItem, state *MusicSyncState) int {
	if state == nil {
		return -1
	}
	key := derefString(state.TrackKey)
	if strings.HasPrefix(key, "bili:") {
		sourceID := key[5:]
		for i, it := range items {
			if it.Source == "bili" && derefString(it.SourceID) == sourceID {
				return i
			}
		}
		return -1
	}
	var songID *int64
	if state.TrackSongID != nil {
		songID = state.TrackSongID
	} else if strings.HasPrefix(key, "ncm:") {
		if v, err := strconv.ParseInt(key[4:], 10, 64); err == nil {
			songID = &v
		}
	}
	if songID == nil {
		return -1
	}
	for i, it := range items {
		if it.SongID == *songID {
			return i
		}
	}
	return -1
}

func (s *Service) handleMusicQueueRemove(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}
	if !s.canPerform(ctx, ack, sc, roomID, "musicQueue", "无权限：没有队列管理权限") {
		return
	}

	id, ok := jsonIntField(raw, "id")
	if !ok {
		ackFail(ack, "参数无效")
		return
	}

	// where 同时限定 id 与 roomId，防跨房间删除
	affected, err := s.MusicQueue.Delete(ctx, roomID, id)
	if err != nil {
		s.Logger.Printf("[music:queue-remove] 删除失败: %v", err)
		ackFail(ack, "删除歌曲失败")
		return
	}
	if affected == 0 {
		ackFail(ack, "歌曲不在队列中")
		return
	}

	// 剩余条目按现有顺序重排为 1..n
	rest, err := s.musicLoadQueue(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[music:queue-remove] 读取队列失败: %v", err)
		ackFail(ack, "删除歌曲失败")
		return
	}
	pairs := make([]store.MusicOrderPair, 0, len(rest))
	for i, it := range rest {
		if it.Order != int64(i+1) {
			pairs = append(pairs, store.MusicOrderPair{ID: it.ID, Order: int64(i + 1)})
		}
	}
	if err := s.MusicQueue.SetOrders(ctx, pairs); err != nil {
		s.Logger.Printf("[music:queue-remove] 压实位次失败: %v", err)
		ackFail(ack, "删除歌曲失败")
		return
	}

	s.musicBroadcastQueue(ctx, roomID)
	ackOK(ack, nil)
}

func (s *Service) handleMusicQueueClear(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}
	if !s.canPerform(ctx, ack, sc, roomID, "musicQueue", "无权限：没有队列管理权限") {
		return
	}

	if err := s.MusicQueue.DeleteByRoom(ctx, roomID); err != nil {
		s.Logger.Printf("[music:queue-clear] 清空失败: %v", err)
		ackFail(ack, "清空队列失败")
		return
	}
	s.musicBroadcastQueue(ctx, roomID)
	ackOK(ack, nil)
}

func (s *Service) handleMusicQueueReorder(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}
	if !s.canPerform(ctx, ack, sc, roomID, "musicQueue", "无权限：没有队列管理权限") {
		return
	}

	items, err := s.musicLoadQueue(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[music:queue-reorder] 读取队列失败: %v", err)
		ackFail(ack, "调整顺序失败")
		return
	}

	ids, ok := jsonIntArrayField(raw, "ids")
	if !ok || !sameIDMultiset(ids, items) {
		ackFail(ack, "排序列表与队列不一致")
		return
	}

	byID := make(map[int64]*store.MusicQueueItem, len(items))
	for _, it := range items {
		byID[it.ID] = it
	}
	pairs := make([]store.MusicOrderPair, 0, len(ids))
	for idx, id := range ids {
		if _, ok := byID[id]; !ok {
			continue
		}
		pairs = append(pairs, store.MusicOrderPair{ID: id, Order: int64(idx + 1)})
	}
	if err := s.MusicQueue.SetOrders(ctx, pairs); err != nil {
		s.Logger.Printf("[music:queue-reorder] 写入失败: %v", err)
		ackFail(ack, "调整顺序失败")
		return
	}

	s.musicBroadcastQueue(ctx, roomID)
	ackOK(ack, nil)
}

// sameIDMultiset 判断 ids 与队列的多重集是否完全一致
//
// 只比长度不够：重复 id 会绕过校验，让某些条目丢掉 order 而另一些被写两次
func sameIDMultiset(ids []int64, items []*store.MusicQueueItem) bool {
	if len(ids) != len(items) {
		return false
	}
	a := make([]int64, len(ids))
	copy(a, ids)
	b := make([]int64, len(items))
	for i, it := range items {
		b[i] = it.ID
	}
	sort.Slice(a, func(i, j int) bool { return a[i] < a[j] })
	sort.Slice(b, func(i, j int) bool { return b[i] < b[j] })
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (s *Service) handleMusicSyncState(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}
	host, err := s.IsRoomHost(ctx, sc.ID, roomID)
	if err != nil {
		s.Logger.Printf("[music:sync-state] 权限判定失败: %v", err)
		ackFail(ack, "同步状态转发失败")
		return
	}
	if !host {
		ackFail(ack, "无权限：仅房主可同步播放状态")
		return
	}
	state := musicStateFromPayload(raw)
	if state == nil {
		ackFail(ack, "同步状态无效")
		return
	}

	// 写服务器基线，观众进度按服务器时间轴推算；clientTs 缺省则不补偿
	if err := s.Music.SetPlayback(ctx, roomID, *state, sc.ID, jsonIntFieldOr(raw, "clientTs", 0)); err != nil {
		s.Logger.Printf("[music:sync-state] 写入基线失败: %v", err)
		ackFail(ack, "同步状态转发失败")
		return
	}

	// 转发给房间内其他成员，不含发送者；进度权威仍在服务器心跳
	payload := map[string]any{"roomId": roomID}
	mergeMusicState(payload, *state)
	s.Hub.EmitRoomExcept(roomID, sc.ID, "music:sync-state", payload)
	ackOK(ack, nil)
}

func (s *Service) handleMusicHostHeartbeat(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}
	host, err := s.IsRoomHost(ctx, sc.ID, roomID)
	if err != nil {
		s.Logger.Printf("[music:host-heartbeat] 权限判定失败: %v", err)
		ackFail(ack, "心跳转发失败")
		return
	}
	if !host {
		ackFail(ack, "无权限发送心跳")
		return
	}
	state := musicStateFromPayload(raw)
	if state == nil {
		ackFail(ack, "心跳状态无效")
		return
	}

	if err := s.Music.ApplyHostHeartbeat(ctx, roomID, *state, sc.ID, jsonIntFieldOr(raw, "clientTs", 0)); err != nil {
		s.Logger.Printf("[music:host-heartbeat] 合并基线失败: %v", err)
		ackFail(ack, "心跳转发失败")
		return
	}

	payload := map[string]any{"roomId": roomID}
	mergeMusicState(payload, *state)
	s.Hub.EmitRoomExcept(roomID, sc.ID, "music:host-heartbeat", payload)
	ackOK(ack, nil)
}

// mergeMusicState 把状态字段摊进 payload，不含 roomId
func mergeMusicState(dst map[string]any, st MusicSyncState) {
	dst["trackSongId"] = st.TrackSongID
	dst["trackKey"] = st.TrackKey
	dst["isPlaying"] = st.IsPlaying
	dst["positionSec"] = st.PositionSec
	dst["playMode"] = st.PlayMode
	dst["updatedAt"] = st.UpdatedAt
}

func (s *Service) handleMusicCheckStatus(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}

	pos, ok := jsNumber(raw["positionSec"])
	isPlaying, okPlaying := jsonBoolField(raw, "isPlaying")
	if !ok || !okPlaying || math.IsNaN(pos) || pos < 0 {
		ackFail(ack, "自检参数无效")
		return
	}

	serverTs := nowMillis()
	serverState, err := s.Music.GetAdvancedState(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[music:check-status] 读取基线失败: %v", err)
		ackFail(ack, "自检失败")
		return
	}
	if serverState == nil {
		// 房间没有基线时明确告知无需同步而不是报错，观众每 10s 会打一次
		ackRaw(ack, musicCheckStatusAck{
			Success: true,
			Data:    &musicCheckStatusData{NeedsSync: false, ServerTs: serverTs},
		})
		return
	}

	needsSync := NeedsProgressSync(NeedsProgressSyncParams{
		ClientCurrentTime:  pos,
		ClientIsPlaying:    isPlaying,
		ClientPlaybackRate: 1,
		ClientTs:           jsonIntFieldOr(raw, "clientTs", 0),
		ServerCurrentTime:  serverState.PositionSec,
		ServerIsPlaying:    serverState.IsPlaying,
	})
	data := &musicCheckStatusData{NeedsSync: needsSync, ServerTs: serverTs}
	if needsSync {
		data.State = serverState
	}
	ackRaw(ack, musicCheckStatusAck{Success: true, Data: data})
}

func (s *Service) handleMusicControlRequest(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}

	action, ok := jsonStringField(raw, "action")
	if !ok {
		ackFail(ack, "参数无效")
		return
	}
	if _, ok := musicControlActions[action]; !ok {
		ackFail(ack, "参数无效")
		return
	}

	var payload struct {
		Item         *musicUpsertItem `json:"item"`
		AfterCurrent bool             `json:"afterCurrent"`
		PositionSec  *float64         `json:"positionSec"`
	}
	if len(args) > 0 {
		_ = json.Unmarshal(args[0], &payload)
	}

	if (action == "addQueue" || action == "playItem") && !payload.Item.valid() {
		ackFail(ack, "歌曲信息不完整")
		return
	}
	// 原样保留客户端发来的 item，透传给房主代理入队/切歌
	var rawItem json.RawMessage
	if v, ok := raw["item"]; ok && !isJSONNull(v) {
		rawItem = v
	}
	// seek 目标进度必须非负、有限且不超过 86400 秒，防误传毫秒
	if action == "seek" {
		pos, ok := jsNumber(raw["positionSec"])
		if !ok || math.IsNaN(pos) || pos < 0 || pos > 86400 {
			ackFail(ack, "进度参数无效")
			return
		}
	}

	// 房主离线时前端走自主控制，不发这个事件
	sharer, err := s.Sessions.FindActiveByRoomRole(ctx, roomID, store.SessionRoleSharer)
	if err != nil {
		s.Logger.Printf("[music:control-request] 查询房主失败: %v", err)
		ackFail(ack, "申请控制失败")
		return
	}
	if sharer == nil {
		ackFail(ack, "房主不在线")
		return
	}

	// from 与 username 以服务器侧 socket 身份为准，防伪造
	forward := map[string]any{
		"roomId": roomID,
		"action": action,
		"from":   sc.ID,
	}
	switch action {
	case "addQueue":
		// 用原始 JSON 转发：结构体序列化会把没传的 biliBvid / biliCid /
		// recommended 补成 null，前端期望这些键直接不存在
		forward["item"] = rawItem
		forward["afterCurrent"] = payload.AfterCurrent
	case "playItem":
		forward["item"] = rawItem
	case "seek":
		pos, _ := jsNumber(raw["positionSec"])
		forward["positionSec"] = pos
	}
	if name := socketUsername(sc); name != nil {
		forward["username"] = *name
	}
	s.Hub.EmitTo(sharer.SocketID, "music:control-request", forward)
	ackOK(ack, nil)
}

func (s *Service) handleMusicControlResponse(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}
	host, err := s.IsRoomHost(ctx, sc.ID, roomID)
	if err != nil {
		s.Logger.Printf("[music:control-response] 权限判定失败: %v", err)
		ackFail(ack, "应答转发失败")
		return
	}
	if !host {
		ackFail(ack, "无权限")
		return
	}

	from, okFrom := jsonStringField(raw, "from")
	action, okAction := jsonStringField(raw, "action")
	approved, okApproved := jsonBoolField(raw, "approved")
	_, known := musicControlActions[action]
	if !okFrom || from == "" || !okAction || !known || !okApproved {
		ackFail(ack, "参数无效")
		return
	}

	// 定向发给申请者，回传 from 供其校验
	s.Hub.EmitTo(from, "music:control-response", map[string]any{
		"approved": approved,
		"action":   action,
		"from":     from,
	})
	ackOK(ack, nil)
}

func (s *Service) handleMusicSyncAck(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}

	sharer, err := s.Sessions.FindActiveByRoomRole(ctx, roomID, store.SessionRoleSharer)
	if err != nil {
		s.Logger.Printf("[music:sync-ack] 查询房主失败: %v", err)
		ackFail(ack, "同步回执转发失败")
		return
	}
	if sharer == nil {
		// 房主不在线时无处转发，静默成功
		ackOK(ack, nil)
		return
	}

	forward := map[string]any{"roomId": roomID}
	if name := socketUsername(sc); name != nil {
		forward["username"] = *name
	}
	s.Hub.EmitTo(sharer.SocketID, "music:sync-ack", forward)
	ackOK(ack, nil)
}

func (s *Service) handleMusicGetState(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	roomID := s.musicRoomID(sc, raw, ack)
	if roomID == "" {
		return
	}

	queue, err := s.musicQueuePayload(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[music:get-state] 构建队列失败: %v", err)
		ackFail(ack, "获取队列失败")
		return
	}
	// 服务器推算后的权威状态；内存未命中读 DB，用于重启后续播
	syncState, err := s.Music.GetAdvancedState(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[music:get-state] 读取基线失败: %v", err)
		ackFail(ack, "获取队列失败")
		return
	}

	hostOnline := false
	if sharer, err := s.Sessions.FindActiveByRoomRole(ctx, roomID, store.SessionRoleSharer); err == nil && sharer != nil {
		hostOnline = true
	} else if err != nil {
		s.Logger.Printf("[music:get-state] 查询房主失败: %v", err)
	}

	ackRaw(ack, musicGetStateOK{
		Success:    true,
		Queue:      queue,
		SyncState:  syncState,
		ServerTs:   nowMillis(),
		HostOnline: hostOnline,
	})
}

// firstObject 把事件第一个参数解成键到原始值的映射
//
// 事件里既有严格字段又有可选字段，逐键判断比结构体更直接
func firstObject(args []json.RawMessage) map[string]json.RawMessage {
	if len(args) == 0 {
		return nil
	}
	trimmed := strings.TrimSpace(string(args[0]))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	var out map[string]json.RawMessage
	if err := json.Unmarshal(args[0], &out); err != nil {
		return nil
	}
	return out
}

// jsonStringField 取字符串字段，缺失、null 或非字符串都返回 false
func jsonStringField(raw map[string]json.RawMessage, key string) (string, bool) {
	v, ok := raw[key]
	if !ok || isJSONNull(v) {
		return "", false
	}
	var s string
	if err := json.Unmarshal(v, &s); err != nil {
		return "", false
	}
	return s, true
}

// jsonBoolField 取布尔字段，只认 JSON 布尔，不认 0/1
func jsonBoolField(raw map[string]json.RawMessage, key string) (bool, bool) {
	v, ok := raw[key]
	if !ok || isJSONNull(v) {
		return false, false
	}
	var b bool
	if err := json.Unmarshal(v, &b); err != nil {
		return false, false
	}
	return b, true
}

// jsonIntField 取整数字段，缺失、null 或非整数返回 false
func jsonIntField(raw map[string]json.RawMessage, key string) (int64, bool) {
	v, ok := raw[key]
	if !ok || isJSONNull(v) {
		return 0, false
	}
	var f float64
	if err := json.Unmarshal(v, &f); err != nil {
		return 0, false
	}
	if f != math.Trunc(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return int64(f), true
}

// jsonIntFieldOr 取整数字段，缺失或非法时返回默认值
func jsonIntFieldOr(raw map[string]json.RawMessage, key string, fallback int64) int64 {
	if v, ok := jsonIntField(raw, key); ok {
		return v
	}
	return fallback
}

// jsonIntArrayField 取整数数组，任一元素不是整数即整体失败
func jsonIntArrayField(raw map[string]json.RawMessage, key string) ([]int64, bool) {
	v, ok := raw[key]
	if !ok || isJSONNull(v) {
		return nil, false
	}
	var arr []json.RawMessage
	if err := json.Unmarshal(v, &arr); err != nil {
		return nil, false
	}
	out := make([]int64, 0, len(arr))
	for _, el := range arr {
		var f float64
		if err := json.Unmarshal(el, &f); err != nil {
			return nil, false
		}
		if f != math.Trunc(f) || math.IsInf(f, 0) {
			return nil, false
		}
		out = append(out, int64(f))
	}
	return out, true
}

// jsNumber 模拟 JS 的 Number(x)：数字直接取，null 与空串为 0，字符串按数值解析，
// 布尔为 0/1，对象或数组失败
//
// seek 走的是 Number 的宽松语义，必须复刻，否则前端用字符串传进度会被拒
func jsNumber(v json.RawMessage) (float64, bool) {
	trimmed := strings.TrimSpace(string(v))
	if trimmed == "" || trimmed == "null" {
		return 0, true
	}
	var f float64
	if err := json.Unmarshal(v, &f); err == nil {
		return f, true
	}
	var s string
	if err := json.Unmarshal(v, &s); err == nil {
		if s == "" {
			return 0, true
		}
		if parsed, err := strconv.ParseFloat(strings.TrimSpace(s), 64); err == nil {
			return parsed, true
		}
	}
	var b bool
	if err := json.Unmarshal(v, &b); err == nil {
		if b {
			return 1, true
		}
		return 0, true
	}
	return 0, false
}

// derefFloat 解引用可空浮点，nil 返回 0
func derefFloat(v *float64) float64 {
	if v == nil {
		return 0
	}
	return *v
}
