package room

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand"
	"strconv"
	"strings"
	"time"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
)

// 评论、弹幕、批注事件：只做校验 → 落库 → 广播，不改房间状态
// 权限只有三条：在房间内（含评论独立窗口的 panelRoomIds）、未被禁言、清空批注要房主
// 广播用 io.to(roomId) 含发送者自己，评论要立刻在自己界面上屏

// CommentDTO 是评论的对外形态
type CommentDTO struct {
	ID        int64  `json:"id"`
	RoomID    string `json:"roomId"`
	Username  string `json:"username"`
	Content   string `json:"content"`
	IsDanmaku bool   `json:"isDanmaku"`
	CreatedAt string `json:"createdAt"`
}

// danmakuEntry 是实时弹幕日志的一条记录
// Time 用指针 + omitempty：videoTime 非有限数时整个键不出现，写成 0 会把弹幕钉在第 0 秒
type danmakuEntry struct {
	ID      string   `json:"id"`
	Content string   `json:"content"`
	Sender  string   `json:"sender"`
	Time    *float64 `json:"time,omitempty"`
}

// danmakuBroadcast 是 send-danmaku 上屏用的载荷
type danmakuBroadcast struct {
	RoomID string `json:"roomId"`
	ID     string `json:"id"`
	Text   string `json:"text"`
	Sender string `json:"sender"`
}

// danmakuMetaPayload 是 danmaku-meta-updated 的载荷
type danmakuMetaPayload struct {
	RoomID string     `json:"roomId"`
	Meta   danmakuDTO `json:"meta"`
}

// danmakuDTO 是弹幕元信息，三个字段都是数组
// 用 json.RawMessage 而非 []any：库里本来就是数组 JSON，原样透传少一层数字精度与 key 序漂移
type danmakuDTO struct {
	BlockKeywords json.RawMessage `json:"blockKeywords"`
	DeletedLog    json.RawMessage `json:"deletedLog"`
	RealtimeLog   json.RawMessage `json:"realtimeLog"`
}

// annotationBroadcast 是批注笔画的转发载荷
// Stroke 用 RawMessage：画布数据结构在客户端演进，服务端只转发；缺失时整个键消失
type annotationBroadcast struct {
	RoomID   string          `json:"roomId"`
	Stroke   json.RawMessage `json:"stroke,omitempty"`
	SenderID string          `json:"senderId"`
}

// bindComments 挂载评论、弹幕、批注事件
func (s *Service) bindComments(sc *sio.Socket) {
	sc.On("send-comment", func(args []json.RawMessage, ack func(...any)) {
		s.handleSendComment(sc, args, ack)
	})
	sc.On("comment-history", func(args []json.RawMessage, ack func(...any)) {
		s.handleCommentHistory(sc, args, ack)
	})
	sc.On("join-room-panel", func(args []json.RawMessage, ack func(...any)) {
		s.handleJoinRoomPanel(sc, args, ack)
	})
	sc.On("send-danmaku", func(args []json.RawMessage, ack func(...any)) {
		s.handleSendDanmaku(sc, args, ack)
	})
	sc.On("annotation-stroke", func(args []json.RawMessage, ack func(...any)) {
		s.handleAnnotationStroke(sc, args, ack)
	})
	sc.On("clear-annotations", func(args []json.RawMessage, ack func(...any)) {
		s.handleClearAnnotations(sc, args, ack)
	})
}

type sendCommentPayload struct {
	RoomID    string `json:"roomId"`
	Content   string `json:"content"`
	IsDanmaku *bool  `json:"isDanmaku"`
}

func (s *Service) handleSendComment(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[sendCommentPayload](args)

	if !s.requireInRoom(ctx, ack, sc, payload.RoomID, "不在该房间中") {
		return
	}

	content := strings.TrimSpace(payload.Content)
	if content == "" {
		ackFail(ack, "评论内容不能为空")
		return
	}

	if uid := socketUserID(sc); uid != nil {
		muted, err := s.IsMuted(ctx, payload.RoomID, *uid)
		if err != nil {
			s.Logger.Printf("[send-comment] 禁言判定失败: %v", err)
			ackFail(ack, "发送评论失败")
			return
		}
		if muted {
			ackFail(ack, "您已被房主禁言")
			return
		}
	}

	username := s.resolveUsername(ctx, sc)
	isDanmaku := payload.IsDanmaku != nil && *payload.IsDanmaku

	if s.Comments == nil {
		ackFail(ack, "发送评论失败")
		return
	}
	comment, err := s.Comments.Create(ctx, payload.RoomID, username, content, isDanmaku)
	if err != nil {
		s.Logger.Printf("[send-comment] 落库失败: %v", err)
		ackFail(ack, "发送评论失败")
		return
	}

	s.broadcastRoom(payload.RoomID, "new-comment", toCommentDTO(comment))
	ackOK(ack, nil)
}

type commentHistoryResponse struct {
	Success  bool         `json:"success"`
	Message  string       `json:"message,omitempty"`
	Comments []CommentDTO `json:"comments,omitempty"`
}

// roomOnlyPayload 是只带 roomId 的载荷
type roomOnlyPayload struct {
	RoomID string `json:"roomId"`
}

func (s *Service) handleCommentHistory(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[roomOnlyPayload](args)

	if !s.requireInRoom(ctx, ack, sc, payload.RoomID, "不在该房间中") {
		return
	}
	if s.Comments == nil {
		ackRaw(ack, commentHistoryResponse{Success: false, Message: "获取评论历史失败"})
		return
	}
	list, err := s.Comments.ListByRoom(ctx, payload.RoomID)
	if err != nil {
		s.Logger.Printf("[comment-history] 读取失败: %v", err)
		ackRaw(ack, commentHistoryResponse{Success: false, Message: "获取评论历史失败"})
		return
	}

	// 空列表必须是 []：nil 切片配 omitempty 会让整个键消失，前端 comments.map 抛 TypeError
	out := make([]CommentDTO, 0, len(list))
	for _, item := range list {
		out = append(out, toCommentDTO(item))
	}
	ackRaw(ack, commentHistoryResponse{Success: true, Comments: out})
}

// handleJoinRoomPanel 让评论独立窗口轻量加入房间
//
// 不走完整进房流程：不建角色语义、不占人数位、不做审批，只在 socket.data.panelRoomIds 留标记并 join
// 后续 send-comment、comment-history、send-danmaku 的在房判定靠这个标记（见 IsInRoom），
// 标记缺失时回落到 canReadRoom
func (s *Service) handleJoinRoomPanel(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[roomOnlyPayload](args)

	room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			ackFail(ack, "房间不存在")
			return
		}
		s.Logger.Printf("[join-room-panel] 读取房间失败: %v", err)
		ackFail(ack, "加入失败")
		return
	}
	if room.Status != "active" {
		ackFail(ack, "房间已关闭")
		return
	}

	allowed, err := s.canReadRoom(ctx, payload.RoomID, sc.DataSnapshot())
	if err != nil {
		s.Logger.Printf("[join-room-panel] 准入判定失败: %v", err)
		ackFail(ack, "加入失败")
		return
	}
	if !allowed {
		ackFail(ack, "请先获准进入房间")
		return
	}

	// 面板连接同一时间只绑定一个房间：替换而不是追加，避免切换房间后仍收到旧房间广播
	previous := panelRoomList(sc.DataSnapshot())
	sc.SetData("panelRoomIds", []string{payload.RoomID})
	for _, oldRoom := range previous {
		if oldRoom == payload.RoomID {
			continue
		}
		sc.Leave(oldRoom)
		s.perm.invalidate(sc.ID, oldRoom)
	}
	sc.Join(payload.RoomID)

	// panel 标记会改变在房判定，缓存必须立刻失效，否则同一 socket 5s 内的评论都会被拒
	s.perm.invalidate(sc.ID, payload.RoomID)
	ackOK(ack, nil)
}

// panelRoomList 解析连接上的面板房间标记（只保留字符串 ID）
func panelRoomList(data map[string]any) []string {
	if data == nil {
		return nil
	}
	var out []string
	switch list := data["panelRoomIds"].(type) {
	case []string:
		for _, id := range list {
			if id != "" {
				out = append(out, id)
			}
		}
	case []any:
		for _, item := range list {
			if id, ok := item.(string); ok && id != "" {
				out = append(out, id)
			}
		}
	}
	return out
}

type sendDanmakuPayload struct {
	RoomID    string   `json:"roomId"`
	Content   string   `json:"content"`
	VideoTime *float64 `json:"videoTime"`
}

func (s *Service) handleSendDanmaku(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[sendDanmakuPayload](args)

	if !s.requireInRoom(ctx, ack, sc, payload.RoomID, "不在该房间中") {
		return
	}

	content := strings.TrimSpace(payload.Content)
	if content == "" {
		ackFail(ack, "弹幕内容不能为空")
		return
	}
	if uid := socketUserID(sc); uid != nil {
		muted, err := s.IsMuted(ctx, payload.RoomID, *uid)
		if err != nil {
			s.Logger.Printf("[send-danmaku] 禁言判定失败: %v", err)
			ackFail(ack, "发送弹幕失败")
			return
		}
		if muted {
			ackFail(ack, "您已被房主禁言")
			return
		}
	}

	username := s.resolveUsername(ctx, sc)
	danmakuID := newDanmakuID()

	// 落库与 danmaku-meta-updated 广播失败不影响上屏：实时弹幕要的是此刻可见，存储是附带能力
	if err := s.appendRealtimeDanmaku(ctx, payload.RoomID, danmakuEntry{
		ID:      danmakuID,
		Content: content,
		Sender:  username,
		Time:    payload.VideoTime,
	}); err != nil {
		s.Logger.Printf("[send-danmaku] 记录实时弹幕失败: %v", err)
	}

	s.broadcastRoom(payload.RoomID, "danmaku", danmakuBroadcast{
		RoomID: payload.RoomID,
		ID:     danmakuID,
		Text:   content,
		Sender: username,
	})
	ackOK(ack, nil)
}

// appendRealtimeDanmaku 追加一条实时弹幕并广播 danmaku-meta-updated
func (s *Service) appendRealtimeDanmaku(ctx context.Context, roomID string, entry danmakuEntry) error {
	if s.Metas == nil {
		return nil
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	meta, err := s.Metas.AppendRealtime(ctx, roomID, raw)
	if err != nil {
		return err
	}
	s.broadcastRoom(roomID, "danmaku-meta-updated", danmakuMetaPayload{
		RoomID: roomID,
		Meta:   toDanmakuDTO(meta),
	})
	return nil
}

type annotationStrokePayload struct {
	RoomID string          `json:"roomId"`
	Stroke json.RawMessage `json:"stroke"`
}

func (s *Service) handleAnnotationStroke(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[annotationStrokePayload](args)

	if !s.requireInRoom(ctx, ack, sc, payload.RoomID, "不在该房间中") {
		return
	}
	s.broadcastRoom(payload.RoomID, "annotation-stroke", annotationBroadcast{
		RoomID:   payload.RoomID,
		Stroke:   payload.Stroke,
		SenderID: sc.ID,
	})
	ackOK(ack, nil)
}

func (s *Service) handleClearAnnotations(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[roomOnlyPayload](args)

	host, err := s.IsRoomHost(ctx, sc.ID, payload.RoomID)
	if err != nil {
		s.Logger.Printf("[clear-annotations] 房主判定失败: %v", err)
		ackFail(ack, "清空批注失败")
		return
	}
	if !host {
		ackFail(ack, "无权限清空批注")
		return
	}

	// 零参数事件：io.to(roomId).emit('clear-annotations')
	if s.Hub != nil && payload.RoomID != "" {
		s.Hub.EmitRoomNoArgs(payload.RoomID, "clear-annotations")
	}
	ackOK(ack, nil)
}

// resolveUsername 取发送者显示名
// 优先用 socketDisplayName（昵称 → 账号名 → 游客默认），缺失才查库并写回 socket.data，避免高频发言重复打 user 表
func (s *Service) resolveUsername(ctx context.Context, sc *sio.Socket) string {
	if name := socketDisplayName(sc); name != nil {
		return *name
	}
	const unknown = "未知用户"
	uid := socketUserID(sc)
	if uid == nil || *uid <= 0 || s.Users == nil {
		return unknown
	}
	user, err := s.Users.FindByID(ctx, *uid)
	if err != nil || user == nil || user.Username == "" {
		return unknown
	}
	if s.Hub != nil {
		s.Hub.SetSocketData(sc.ID, "username", user.Username)
	}
	return user.Username
}

// broadcastRoom 向房间内所有连接广播（含发送者本身）
func (s *Service) broadcastRoom(roomID, event string, payload any) {
	if s.Hub == nil || roomID == "" {
		return
	}
	s.Hub.EmitRoom(roomID, event, payload)
}

// toCommentDTO 转成对外形态；createdAt 固定为毫秒三位加 Z 后缀的 ISO 时间
func toCommentDTO(c *store.Comment) CommentDTO {
	return CommentDTO{
		ID:        c.ID,
		RoomID:    c.RoomID,
		Username:  c.Username,
		Content:   c.Content,
		IsDanmaku: c.IsDanmaku,
		CreatedAt: c.CreatedAt.UTC().Format("2006-01-02T15:04:05.000Z"),
	}
}

// toDanmakuDTO 把三列 JSON 文本还原成数组（坏数据按 [] 处理）
func toDanmakuDTO(meta *store.DanmakuMeta) danmakuDTO {
	return danmakuDTO{
		BlockKeywords: jsonArrayOrEmpty(meta.BlockKeywords),
		DeletedLog:    jsonArrayOrEmpty(meta.DeletedLog),
		RealtimeLog:   jsonArrayOrEmpty(meta.RealtimeLog),
	}
}

func jsonArrayOrEmpty(text string) json.RawMessage {
	trimmed := strings.TrimSpace(text)
	if strings.HasPrefix(trimmed, "[") {
		return json.RawMessage(trimmed)
	}
	return json.RawMessage("[]")
}

// newDanmakuID 生成 <毫秒时间戳>-<6 位 base36> 形式的弹幕 ID
// 前端按 - 切分取时间戳做去重与本地回放，形状不能改
func newDanmakuID() string {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
	var sb strings.Builder
	sb.WriteString(strconv.FormatInt(time.Now().UnixMilli(), 10))
	sb.WriteByte('-')
	for i := 0; i < 6; i++ {
		sb.WriteByte(alphabet[rand.Intn(len(alphabet))])
	}
	return sb.String()
}
