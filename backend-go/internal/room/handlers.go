package room

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
)

// hostJoinGrace 是房主离线后观众仍可加入的宽限期
// 比重连宽限期（10 分钟）短一半：再久房间里就没人能控制播放
const hostJoinGrace = 5 * time.Minute

// roomIDAlphabet 是房间号字符集，与历史房间号的生成规则一致
const roomIDAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

// handlerCtx 为单个事件提供超时上下文
// handler 在传输读协程里同步执行，一个卡住的查询会连带卡掉同一连接的心跳与后续事件
func handlerCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 10*time.Second)
}

func socketUserID(sc *sio.Socket) *int64 {
	v, ok := sc.GetData("userId")
	if !ok {
		return nil
	}
	switch n := v.(type) {
	case int64:
		return &n
	case float64:
		i := int64(n)
		return &i
	case int:
		i := int64(n)
		return &i
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return &i
		}
	}
	return nil
}

func socketRole(sc *sio.Socket) string {
	value, _ := sc.GetData("role")
	if v, ok := value.(string); ok {
		return v
	}
	return RoleGuest
}

func socketUsername(sc *sio.Socket) *string {
	value, _ := sc.GetData("username")
	if v, ok := value.(string); ok && v != "" {
		return &v
	}
	return nil
}

func socketGuestID(sc *sio.Socket) *string {
	value, _ := sc.GetData("guestId")
	if v, ok := value.(string); ok && v != "" {
		return &v
	}
	return nil
}

// AckResponse 是 ack 回调的应答体
// data 为 nil 时整个键消失（即 {success:true}），下发 "data":null 会让前端判断多一种形态
type AckResponse struct {
	Success bool   `json:"success"`
	Message string `json:"message,omitempty"`
	Code    string `json:"code,omitempty"`
	Data    any    `json:"data,omitempty"`
}

func safeAck(ack func(...any), resp AckResponse) {
	if ack == nil {
		return
	}
	// 客户端可能已断开，ack 写不出去是正常现象
	defer func() { _ = recover() }()
	ack(resp)
}

func ackOK(ack func(...any), data any) {
	safeAck(ack, AckResponse{Success: true, Data: data})
}

func ackOKMsg(ack func(...any), message string, data any) {
	safeAck(ack, AckResponse{Success: true, Message: message, Data: data})
}

func ackFail(ack func(...any), message string) {
	safeAck(ack, AckResponse{Success: false, Message: message})
}

func ackFailCode(ack func(...any), code, message string) {
	safeAck(ack, AckResponse{Success: false, Code: code, Message: message})
}

// ackRaw 原样发送应答体
// AckResponse 的 Data 带 omitempty，表达不了「data 键存在但值为 null」
// watch-together-request-state 用 data: null 表示房间暂无播放状态，前端靠它区分「没数据」与「字段缺失」
func ackRaw(ack func(...any), resp any) {
	if ack == nil {
		return
	}
	defer func() { _ = recover() }()
	ack(resp)
}

// decodePayload 把事件第一个参数解成结构体
// 参数缺失或为 null 时返回零值且 ok=false，这是正常路径不是错误
func decodePayload[T any](args []json.RawMessage) (T, bool) {
	var out T
	if len(args) == 0 {
		return out, false
	}
	raw := strings.TrimSpace(string(args[0]))
	if raw == "" || raw == "null" {
		return out, false
	}
	if err := json.Unmarshal(args[0], &out); err != nil {
		return out, false
	}
	return out, true
}

// AttachSocket 把房间相关事件挂到一条新连接上
// 注册顺序固定：同一事件被多个模块认领时以先注册者为准，不能随意调换
func (s *Service) AttachSocket(sc *sio.Socket) {
	s.bindLifecycle(sc)
	s.bindRoomSettings(sc)
	s.bindDisconnect(sc)
	s.bindRegisterHost(sc)
	s.bindViewerJoin(sc)
	// 成员的房间内昵称，改名时广播 viewer-renamed
	s.bindDisplayName(sc)
	s.bindViewerManagement(sc)
	// 播放控制、影片列表、字幕轨道、跳转申请：事件名两两不重叠，顺序不影响行为
	s.bindPlaybackSync(sc)
	s.bindMovieList(sc)
	s.bindSubtitleAndTracks(sc)
	s.bindSeekApproval(sc)
	s.bindComments(sc)
	// 一起听音乐：队列增删改查、播放状态与心跳、观众申请制控制
	s.bindMusic(sc)
	// 房主就绪与共享失败广播，房间级通知，不是信令
	s.bindWebRTC(sc)
	// 自建语音（VOICE_MODE=sfu），process 模式下为空操作
	s.bindVoiceRTC(sc)
	// CLI 代理、预览源、投屏子模式
	s.bindMisc(sc)
	// 房间悬浮层（Live2D）：模型声明、15Hz 指针上报、快照补拉
	s.bindLive2D(sc)
}

// bindLifecycle 注册建房、房主离开、关房与管理员关房事件
func (s *Service) bindLifecycle(sc *sio.Socket) {
	sc.On("create-room", func(args []json.RawMessage, ack func(...any)) {
		s.handleCreateRoom(sc, args, ack)
	})
	sc.On("host-leave", func(_ []json.RawMessage, ack func(...any)) {
		s.handleHostLeave(sc, ack)
	})
	sc.On("leave-room", func(args []json.RawMessage, ack func(...any)) {
		s.handleLeaveRoom(sc, args, ack)
	})
	sc.On("close-room", func(_ []json.RawMessage, ack func(...any)) {
		s.handleCloseRoom(sc, ack)
	})
	sc.On("admin-close-room", func(args []json.RawMessage, ack func(...any)) {
		s.handleAdminCloseRoom(sc, args, ack)
	})
}

type createRoomPayload struct {
	Name            *string `json:"name"`
	Password        *string `json:"password"`
	MaxViewers      *int64  `json:"maxViewers"`
	RequireApproval *bool   `json:"requireApproval"`
	Mode            *string `json:"mode"`
}

func (s *Service) handleCreateRoom(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[createRoomPayload](args)

	userID := int64(0)
	if uid := socketUserID(sc); uid != nil {
		userID = *uid
	}
	role := socketRole(sc)

	settings, err := s.Settings.Get(ctx)
	if err != nil {
		s.Logger.Printf("[create-room] 读取设置失败: %v", err)
	}
	if !CanCreateRoom(role, settings) {
		hint := "无权限：当前账号无法创建房间"
		if role == RoleGuest {
			hint = "请先登录后再创建房间"
		} else if settings != nil && settings.RoomCreationMode == "admin-only" {
			hint = "无权限：当前仅管理员可创建房间（请联系管理员开启「所有用户」权限）"
		}
		ackFail(ack, hint)
		return
	}

	if payload.MaxViewers != nil && (*payload.MaxViewers < 1 || *payload.MaxViewers > 100) {
		ackFail(ack, "观看人数必须为 1 到 100 的整数")
		return
	}
	if payload.Mode != nil && !validRoomMode(*payload.Mode) {
		ackFail(ack, "房间模式无效")
		return
	}

	// 建新房间前先退出旧房间，否则同一 socket 会继续收到旧房间的 movie-list
	oldSharer, err := s.SharerBySocketID(ctx, sc.ID)
	if err != nil {
		s.Logger.Printf("[create-room] 查询旧会话失败: %v", err)
	}
	if oldSharer != nil && oldSharer.RoomID != "" {
		sc.Leave(oldSharer.RoomID)
		if err := s.Sessions.EndByID(ctx, oldSharer.ID); err != nil {
			s.Logger.Printf("[create-room] 结束旧会话失败: %v", err)
		}
		s.perm.invalidate(oldSharer.SocketID, oldSharer.RoomID)
		s.CancelReconnectTimer(oldSharer.RoomID)
	}

	roomID, err := s.uniqueRoomID(ctx)
	if err != nil {
		s.Logger.Printf("[create-room] 生成房间号失败: %v", err)
		ackFail(ack, "创建房间失败")
		return
	}

	var passwordHash *string
	rawPassword := ""
	if payload.Password != nil {
		rawPassword = strings.TrimSpace(*payload.Password)
	}
	if rawPassword != "" {
		// cost 10：与历史数据里的 hash 互验
		hashed, err := bcrypt.GenerateFromPassword([]byte(rawPassword), 10)
		if err != nil {
			s.Logger.Printf("[create-room] 加密密码失败: %v", err)
			ackFail(ack, "创建房间失败")
			return
		}
		h := string(hashed)
		passwordHash = &h
	}

	name := "房间 " + roomID
	if payload.Name != nil && strings.TrimSpace(*payload.Name) != "" {
		name = strings.TrimSpace(*payload.Name)
	}
	maxViewers := int64(10)
	if payload.MaxViewers != nil {
		maxViewers = *payload.MaxViewers
	}
	mode := "screen-share"
	if payload.Mode != nil {
		mode = *payload.Mode
	}
	requireApproval := false
	if payload.RequireApproval != nil {
		requireApproval = *payload.RequireApproval
	}

	var owner *int64
	if userID > 0 {
		uid := userID
		owner = &uid
	}

	room := &store.Room{
		RoomID:          roomID,
		Name:            &name,
		Password:        passwordHash,
		MaxViewers:      maxViewers,
		Status:          "active",
		Mode:            mode,
		RequireApproval: requireApproval,
		OwnerUserID:     owner,
	}
	if err := s.Rooms.Create(ctx, room); err != nil {
		s.Logger.Printf("[create-room] 落库失败: %v", err)
		ackFail(ack, "创建房间失败")
		return
	}

	// 房主注册：建 sharer 会话并进房间，失败不回滚房间
	// 留下的是「房间建了但没人注册」，重进会走 register-host 恢复
	if _, err := s.RegisterHost(ctx, sc.ID, roomID, userID); err != nil {
		s.Logger.Printf("[create-room] 注册房主失败: %v", err)
		ackFail(ack, "创建房间失败")
		return
	}
	s.joinSocketRoom(sc, roomID)

	ackOK(ack, map[string]any{"roomId": roomID, "mode": mode})
}

// handleLeaveRoom 观众主动退出房间：结束会话、退出广播组并广播 viewer-left
// 与断线不同，连接仍保留，不触发重连宽限或关房；房主退出走 host-leave
func (s *Service) handleLeaveRoom(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[roomOnlyPayload](args)
	if payload.RoomID == "" {
		ackFail(ack, "缺少房间号")
		return
	}
	sess, err := s.Sessions.FindActiveByRoomSocket(ctx, payload.RoomID, sc.ID)
	if err != nil {
		s.Logger.Printf("[leave-room] 查询会话失败: %v", err)
		ackFail(ack, "退出房间失败")
		return
	}
	if sess == nil {
		// 已经不在房（重复退出、仅面板连接）也保证退出广播组
		s.leaveSocketRoom(sc, payload.RoomID)
		ackOK(ack, nil)
		return
	}
	if sess.Role != store.SessionRoleViewer {
		ackFail(ack, "房主请使用离开房间")
		return
	}
	if err := s.departViewerSession(ctx, sc, sess); err != nil {
		s.Logger.Printf("[leave-room] 退出失败 %s: %v", payload.RoomID, err)
		ackFail(ack, "退出房间失败")
		return
	}
	ackOK(ack, nil)
}

func (s *Service) handleHostLeave(sc *sio.Socket, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	sharer, err := s.SharerBySocketID(ctx, sc.ID)
	if err != nil {
		s.Logger.Printf("[host-leave] 查询会话失败: %v", err)
		ackFail(ack, "离开房间失败")
		return
	}
	if sharer == nil {
		ackFail(ack, "无权限离开房间")
		return
	}
	roomID := sharer.RoomID

	// 步骤与断线处理一致：结束会话 → 清 hostSocketId → 广播 → 起重连定时器
	// 区别只是房主还能继续用这条连接浏览别的页面
	if _, err := s.EndSession(ctx, sc.ID); err != nil {
		s.Logger.Printf("[host-leave] 结束会话失败: %v", err)
		ackFail(ack, "离开房间失败")
		return
	}
	if s.Live2DRemove(roomID, sc.ID) && s.Hub != nil {
		s.Hub.EmitRoom(roomID, "live2d-patch", live2dPatchOut{
			RoomID: roomID, Rem: []string{sc.ID},
		})
	}
	if err := s.Playback.UpdateHostSocket(ctx, roomID, nil); err != nil {
		s.Logger.Printf("[host-leave] 清空房主 socket 失败: %v", err)
	}
	s.hostControlDisconnected(ctx, roomID, sc.ID)

	if s.Hub != nil {
		s.Hub.Leave(sc.ID, roomID)
	} else {
		sc.Leave(roomID)
	}
	ackOK(ack, nil)
}

func (s *Service) handleCloseRoom(sc *sio.Socket, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	sharer, err := s.SharerBySocketID(ctx, sc.ID)
	if err != nil {
		s.Logger.Printf("[close-room] 查询会话失败: %v", err)
		ackFail(ack, "关闭房间失败")
		return
	}
	if sharer == nil {
		ackFail(ack, "无权限关闭房间")
		return
	}
	// 先取消重连定时器，避免 10 分钟后再触发一次关闭，重复广播 room-closed
	s.CancelReconnectTimer(sharer.RoomID)

	if err := s.CloseAndNotify(ctx, sharer.RoomID, sc.ID); err != nil {
		s.Logger.Printf("[close-room] 关闭失败: %v", err)
		ackFail(ack, "关闭房间失败")
		return
	}
	sc.Leave(sharer.RoomID)
	ackOK(ack, nil)
}

type adminCloseRoomPayload struct {
	RoomID string `json:"roomId"`
}

func (s *Service) handleAdminCloseRoom(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	role := socketRole(sc)
	if role != RoleAdmin && role != RoleRoot {
		ackFail(ack, "无权限：仅管理员可关闭房间")
		return
	}
	payload, _ := decodePayload[adminCloseRoomPayload](args)

	room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID)
	if err != nil || room == nil {
		ackFail(ack, "房间不存在")
		return
	}
	sharer, err := s.Sharer(ctx, payload.RoomID)
	if err != nil {
		s.Logger.Printf("[admin-close-room] 查询房主失败: %v", err)
	}
	sharerSocketID := ""
	if sharer != nil {
		sharerSocketID = sharer.SocketID
	}

	s.CancelReconnectTimer(payload.RoomID)
	if err := s.CloseAndNotify(ctx, payload.RoomID, sharerSocketID); err != nil {
		s.Logger.Printf("[admin-close-room] 关闭失败: %v", err)
		ackFail(ack, "关闭房间失败")
		return
	}
	ackOK(ack, nil)
}

// bindRegisterHost 注册房主上线与重连事件
func (s *Service) bindRegisterHost(sc *sio.Socket) {
	sc.On("register-host", func(args []json.RawMessage, ack func(...any)) {
		s.handleRegisterHost(sc, args, ack)
	})
}

type registerHostPayload struct {
	RoomID string `json:"roomId"`
}

func (s *Service) handleRegisterHost(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[registerHostPayload](args)
	uid := socketUserID(sc)
	userID := int64(0)
	if uid != nil {
		userID = *uid
	}

	// 只允许房间登记的所有者本人恢复主持：register-host 不带房间密码，
	// 不能像 request-join 那样允许任意非游客认领无主房间，否则会绕过密码直接当房主
	room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID)
	if err != nil || room == nil {
		ackFail(ack, "房间不存在或无权限")
		return
	}
	if room.Status != "active" || socketRole(sc) == RoleGuest || uid == nil ||
		room.OwnerUserID == nil || *room.OwnerUserID != userID {
		ackFail(ack, "房间不存在或无权限")
		return
	}

	// 同一账号不能在两个标签页同时当房主；真正的重连旧 socket 已断，session 会被复用
	if existing, err := s.ActiveSessionByUser(ctx, payload.RoomID, uid); err != nil {
		s.Logger.Printf("[register-host] 查询既有会话失败: %v", err)
	} else if existing != nil && existing.SocketID != sc.ID {
		if s.Hub != nil && s.Hub.Connected(existing.SocketID) {
			ackFailCode(ack, "ALREADY_IN_ROOM", "该账户已在此房间内，不能同时打开多个标签页")
			return
		}
		// 旧 socket 已断但 session 没清理（进程被杀等），收尾后放行
		if _, err := s.EndSession(ctx, existing.SocketID); err != nil {
			s.Logger.Printf("[register-host] 结束陈旧会话失败: %v", err)
		}
	}

	result, err := s.RegisterHost(ctx, sc.ID, payload.RoomID, userID)
	if err != nil {
		s.Logger.Printf("[register-host] 注册失败: %v", err)
		ackFail(ack, "恢复房主身份失败")
		return
	}
	if result == nil {
		ackFail(ack, "房间不存在或无权限")
		return
	}

	s.joinSocketRoom(sc, payload.RoomID)
	// 房主身份恢复即主持恢复：清掉无主持标记并通知房间，观众从「跟随服务器」切回「跟随房主」
	s.clearHostless(payload.RoomID)
	s.sendStreamStatus(sc.ID, room)

	// 同步 DB 影片到运行时状态并广播 movie-list
	// 后端重启后内存是空的，不恢复的话 play-movie 会一直报「影片不存在」
	if err := s.BroadcastMovieList(ctx, payload.RoomID); err != nil {
		s.Logger.Printf("[register-host] 广播影片列表失败: %v", err)
	}

	// sharer-ready 只发给别人：房主自己也收会让 viewer-events 监听器重复触发
	s.emitRoomExcept(sc, payload.RoomID, "sharer-ready", map[string]any{"roomId": payload.RoomID})

	data := map[string]any{
		"mode":            result.Mode,
		"shareMethod":     result.ShareMethod,
		"name":            result.Name,
		"streamKey":       result.StreamKey,
		"requireApproval": result.RequireApproval,
	}
	if result.Playback != nil {
		data["playback"] = result.Playback
	}
	s.sendMemberSnapshot(ctx, sc.ID, payload.RoomID)
	ackOK(ack, data)
}

// bindViewerJoin 注册观众进房申请事件
func (s *Service) bindViewerJoin(sc *sio.Socket) {
	sc.On("request-join", func(args []json.RawMessage, ack func(...any)) {
		s.handleRequestJoin(sc, args, ack)
	})
}

type requestJoinPayload struct {
	RoomID   string `json:"roomId"`
	Password string `json:"password"`
	// Name 是成员在本房间内的显示名（昵称），为空时沿用账号名或游客默认
	Name string `json:"name"`
}

func (s *Service) handleRequestJoin(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[requestJoinPayload](args)
	// 先把昵称挂到连接上，后面 viewer-joined 广播就能直接带上显示名
	if name, ok := normalizeDisplayName(payload.Name); ok {
		sc.SetData(displayNameKey, name)
	}
	role := socketRole(sc)

	room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID)
	if err != nil || room == nil {
		ackFail(ack, "房间不存在")
		return
	}
	if room.Status != "active" {
		ackFail(ack, "房间已关闭")
		return
	}

	uid := socketUserID(sc)
	userID := int64(0)
	if uid != nil {
		userID = *uid
	}

	// 同账号多端检测：游客共享 userId=0 不能按它判定，会互相顶替
	// 游客与 root 以外的身份都要查设置；游客跳过设置查询，省一次无谓的 DB 往返
	if uid != nil && role != RoleGuest {
		var settings *store.SystemSettings
		if s.Settings != nil {
			settings, err = s.Settings.Get(ctx)
			if err != nil {
				s.Logger.Printf("[request-join] 读取设置失败: %v", err)
			}
		}
		if settings == nil || !settings.RoomMultiInstanceLogin {
			existing, err := s.ActiveSessionByUser(ctx, payload.RoomID, uid)
			if err != nil {
				s.Logger.Printf("[request-join] 查询既有会话失败: %v", err)
			} else if existing != nil && existing.SocketID != sc.ID {
				if s.Hub != nil && s.Hub.Connected(existing.SocketID) {
					ackFailCode(ack, "ALREADY_IN_ROOM", "该账户已在此房间内，不能同时打开多个标签页")
					return
				}
				if _, err := s.EndSession(ctx, existing.SocketID); err != nil {
					s.Logger.Printf("[request-join] 结束陈旧会话失败: %v", err)
				}
			}
		}
	}

	// 房主刷新页面后 sessionStorage 标记丢失，会走观众流程
	// 这里按 owner 直接恢复成房主，否则刷新一次就变观众、房间里没人能控播
	// 无主房间允许登录用户认领，但必须先过房间密码：否则知道房号就能跳过密码接管房间
	isOwner := room.OwnerUserID != nil && *room.OwnerUserID == userID
	canClaimOrphan := room.OwnerUserID == nil && uid != nil && role != RoleGuest
	if uid != nil && role != RoleGuest && (isOwner || canClaimOrphan) {
		if !isOwner {
			if ok, throttled := s.verifyJoinPassword(room, sc, uid, role, payload.Password); !ok {
				ackFail(ack, joinPasswordFailure(throttled))
				return
			}
		}
		if err := s.leaveOtherRoomSessions(ctx, sc, payload.RoomID); err != nil {
			s.Logger.Printf("[request-join] 退出旧房间失败: %v", err)
		}
		hostResult, err := s.RegisterHost(ctx, sc.ID, payload.RoomID, userID)
		if err != nil {
			s.Logger.Printf("[request-join] 恢复房主失败: %v", err)
		} else if hostResult != nil {
			s.joinSocketRoom(sc, payload.RoomID)
			s.sendStreamStatus(sc.ID, room)
			if err := s.BroadcastMovieList(ctx, payload.RoomID); err != nil {
				s.Logger.Printf("[request-join] 广播影片列表失败: %v", err)
			}
			s.emitRoomExcept(sc, payload.RoomID, "sharer-ready", map[string]any{"roomId": payload.RoomID})
			ackOKMsg(ack, "已恢复房主身份", map[string]any{
				"mode":        hostResult.Mode,
				"shareMethod": hostResult.ShareMethod,
				"streamKey":   hostResult.StreamKey,
				"isHost":      true,
			})
			return
		}
	}

	// 密码校验：root 直接放行，其余走 bcrypt（空密码直接拒绝，不白跑一次 bcrypt）
	if ok, throttled := s.verifyJoinPassword(room, sc, uid, role, payload.Password); !ok {
		ackFail(ack, joinPasswordFailure(throttled))
		return
	}

	own, err := s.ActiveSession(ctx, sc.ID)
	if err != nil {
		s.Logger.Printf("[request-join] 查询当前会话失败: %v", err)
	}

	// 已经在这个房间里（重复 request-join）：不新建会话，补发当前房间快照即可
	// 同一 socket 从其他房间返回、或 React 重放事件时靠这条路径重新对齐数据
	if own != nil && own.RoomID == payload.RoomID {
		s.resyncJoinedViewer(ctx, sc, room, ack)
		return
	}
	// 同一 socket 直接加入另一个房间：先结束旧房间会话并退出旧广播组
	// 不清理会让旧房间一直占着人数位、并继续收到旧房间的事件
	if own != nil && own.RoomID != payload.RoomID && own.Role == store.SessionRoleViewer {
		if err := s.departViewerSession(ctx, sc, own); err != nil {
			s.Logger.Printf("[request-join] 退出旧房间失败: %v", err)
		}
	}

	alreadyApproved := uid != nil && *uid > 0 && approvedContains(room.ApprovedViewers, *uid)
	// 只有需要审批且不在白名单时才提前查人数：人数上限的权威判定在准入锁内，
	// 免审批与白名单路径由 finishJoin 统一报错，少一次全量 session 查询
	if room.RequireApproval && !alreadyApproved {
		count, err := s.ViewerCount(ctx, payload.RoomID)
		if err != nil {
			s.Logger.Printf("[request-join] 统计观众失败: %v", err)
			ackFail(ack, "加入房间失败")
			return
		}
		if count >= room.MaxViewers {
			ackFail(ack, "房间观看人数已达上限")
			return
		}
	}

	// A live OBS publisher can outlast the browser session. New approval
	// requests still require a connected host; existing grants remain valid.
	var sharer *store.Session
	if room.RequireApproval || s.tracksStreamPresence(room) {
		sharer, err = s.Sharer(ctx, payload.RoomID)
		if sharer != nil && s.Hub != nil && !s.Hub.Connected(sharer.SocketID) {
			sharer = nil
		}
	} else {
		sharer, err = s.RecentSharer(ctx, payload.RoomID, hostJoinGrace)
	}
	if err != nil {
		s.Logger.Printf("[request-join] 查询房主失败: %v", err)
		ackFail(ack, "加入房间失败")
		return
	}
	if sharer == nil && !((!room.RequireApproval || alreadyApproved) && s.IsStreamPublishing(room)) {
		ackFail(ack, "分享端不在线")
		return
	}

	if !room.RequireApproval {
		s.finishJoin(ctx, sc, room, uid, false, ack)
		return
	}

	// 需审批：已批准过的用户（持久化白名单）直接进，不必再等房主点一次
	if alreadyApproved {
		s.finishJoin(ctx, sc, room, uid, true, ack)
		return
	}

	sc.SetData(pendingRoomIDKey, payload.RoomID)
	if s.Hub != nil {
		s.Hub.EmitTo(sharer.SocketID, "join-request", map[string]any{"viewerSocketId": sc.ID})
	}
	ackOKMsg(ack, "等待分享端确认", map[string]any{
		"mode":        room.Mode,
		"shareMethod": room.ShareMethod,
	})
}

// finishJoin 执行「免审批」与「命中白名单」两条加入路径共用的收尾动作
// 顺序固定：join-approved →（白名单路径）房管列表 → movie-list → current-movie → 字幕补发
// → viewer-joined → 补发在线观众 → 全量成员快照
// withModerators 只在白名单路径为 true：额外下发房管列表给权限 UI 初始化，免审批路径不下发
func (s *Service) finishJoin(ctx context.Context, sc *sio.Socket, room *store.Room, uid *int64, withModerators bool, ack func(...any)) {
	roomID := room.RoomID
	_, viewers, created, err := s.admitViewer(ctx, sc.ID, roomID, room, uid, socketGuestID(sc))
	if err != nil {
		s.Logger.Printf("[request-join] 准入失败 %s: %v", roomID, err)
		ackFail(ack, joinAdmissionFailure(err))
		return
	}
	if !created {
		// 并发重复请求：另一条准入已建好会话并广播过，这里只补发快照
		s.resyncJoinedViewer(ctx, sc, room, ack)
		return
	}
	s.joinSocketRoom(sc, roomID)
	s.sendStreamStatus(sc.ID, room)

	if s.Hub != nil {
		s.sendJoinBootstrap(room, sc.ID, withModerators)

		joined := map[string]any{
			"viewerSocketId": sc.ID,
			"userId":         anyOrNil(uid),
			"username":       displayNameOr(sc, "未知用户"),
			"role":           "viewer",
		}
		// 游客没有 userId，逐人点片权限按 guestId 记账，前端靠这个字段定位到人
		if gid := socketGuestID(sc); gid != nil && *gid != "" {
			joined["guestId"] = *gid
		}
		s.Hub.EmitRoom(roomID, "viewer-joined", joined)
		s.sendExistingViewersList(sc.ID, viewers)
		s.Hub.EmitTo(sc.ID, "room-members", s.memberSnapshotFrom(room, viewers))
	}

	ackOKMsg(ack, "已加入房间", map[string]any{
		"mode":        room.Mode,
		"shareMethod": room.ShareMethod,
	})
}

// resyncJoinedViewer 给已在房内的同一 socket 补发最新房间快照
// 用于重复 request-join、观众从其他页面返回房间，以及并发准入的落败请求
func (s *Service) resyncJoinedViewer(ctx context.Context, sc *sio.Socket, room *store.Room, ack func(...any)) {
	s.joinSocketRoom(sc, room.RoomID)
	s.sendStreamStatus(sc.ID, room)
	if s.Hub != nil {
		s.sendJoinBootstrap(room, sc.ID, false)
		if viewers, err := s.Viewers(ctx, room.RoomID); err != nil {
			s.Logger.Printf("[request-join] 读取在线观众失败: %v", err)
		} else {
			s.Hub.EmitTo(sc.ID, "room-members", s.memberSnapshotFrom(room, viewers))
		}
	}
	ackOKMsg(ack, "已加入房间", map[string]any{
		"mode":        room.Mode,
		"shareMethod": room.ShareMethod,
	})
}

// sendJoinBootstrap 下发进房所需的房间状态快照（单连接定向）
func (s *Service) sendJoinBootstrap(room *store.Room, socketID string, withModerators bool) {
	if s.Hub == nil || room == nil {
		return
	}
	roomID := room.RoomID
	s.Hub.EmitTo(socketID, "join-approved", joinApprovedPayload(room))
	if withModerators {
		// 房管列表先于影片列表下发，供权限 UI 初始化
		s.Hub.EmitTo(socketID, "moderators-changed", s.moderatorEvent(roomID, parseIDList(room.Moderators)))
	}
	s.Hub.EmitTo(socketID, "movie-list", map[string]any{"movies": s.Movies(roomID)})
	s.Hub.EmitTo(socketID, "current-movie", map[string]any{"movieId": s.CurrentMovieID(roomID)})
	s.sendSubtitleBootstrap(roomID, socketID)
}

// joinApprovedPayload 组装 join-approved 载荷
// 顺带携带点片权限：观众在审批通过前读不到 REST 权限接口，避免进房后再多打一次 HTTP
func joinApprovedPayload(room *store.Room) map[string]any {
	return map[string]any{
		"roomId":      room.RoomID,
		"mode":        room.Mode,
		"shareMethod": room.ShareMethod,
		"name":        room.Name,
		"permission":  ParseMoviePermission(room.MoviePermission),
	}
}

// sendSubtitleBootstrap 补发房主当前字幕：字幕只在房主变更时实时转发，中途加入的观众否则永远收不到
// 优先发拆分的 subtitle-settings 与 subtitle-tracks，只有旧的整份缓存才发 subtitle-update
func (s *Service) sendSubtitleBootstrap(roomID, socketID string) {
	if s.Hub == nil {
		return
	}
	subSettings := s.SubtitleSettings(roomID)
	subTracks := s.SubtitleTracks(roomID)
	if subSettings != nil {
		s.Hub.EmitTo(socketID, "subtitle-settings", subSettings)
	}
	if subTracks != nil {
		s.Hub.EmitTo(socketID, "subtitle-tracks", subTracks)
	}
	if subSettings == nil && subTracks == nil {
		if sub := s.Subtitle(roomID); sub != nil {
			s.Hub.EmitTo(socketID, "subtitle-update", sub)
		}
	}
}

// joinAdmissionFailure 把准入错误转成面向用户的提示
func joinAdmissionFailure(err error) string {
	switch {
	case errors.Is(err, ErrRoomFull):
		return "房间观看人数已达上限"
	case errors.Is(err, ErrRoomClosed):
		return "房间已关闭"
	case errors.Is(err, ErrViewerGone):
		return "观看者已断开连接"
	default:
		return "加入房间失败"
	}
}

// joinPasswordFailure 统一密码校验失败的 ack 文案
func joinPasswordFailure(throttled bool) string {
	if throttled {
		return "密码尝试次数过多，请稍后再试"
	}
	return "密码错误"
}

// verifyJoinPassword 校验房间密码，返回 (是否通过, 是否因限流被拒)
// root 与无密码房间直接放行；空密码在 bcrypt 前直接拒绝；失败按房间与身份限流
func (s *Service) verifyJoinPassword(room *store.Room, sc *sio.Socket, uid *int64, role, password string) (bool, bool) {
	if role == RoleRoot || room == nil || !room.HasPassword || room.Password == nil {
		return true, false
	}
	key := joinPasswordKey(room.RoomID, sc, uid)
	if s.joinPwdRate != nil {
		if res := s.joinPwdRate.Allow(key); !res.Allowed {
			return false, true
		}
	}
	if password == "" {
		return false, false
	}
	if err := bcrypt.CompareHashAndPassword([]byte(*room.Password), []byte(password)); err != nil {
		return false, false
	}
	if s.joinPwdRate != nil {
		s.joinPwdRate.Reset(key)
	}
	return true, false
}

// joinPasswordKey 按房间与身份生成限流键：登录用户按 userId、游客按 guestId、兜底按 socket
func joinPasswordKey(roomID string, sc *sio.Socket, uid *int64) string {
	if uid != nil && *uid > 0 {
		return fmt.Sprintf("u:%s:%d", roomID, *uid)
	}
	if gid := socketGuestID(sc); gid != nil && *gid != "" {
		return fmt.Sprintf("g:%s:%s", roomID, *gid)
	}
	socketID := ""
	if sc != nil {
		socketID = sc.ID
	}
	return fmt.Sprintf("s:%s:%s", roomID, socketID)
}

// sendExistingViewersList 给新观众补发已在线的其他观众
// 新观众只能通过别人的 viewer-joined 感知后续加入者，看不到之前的，在线人数会一直是 1
func (s *Service) sendExistingViewersList(socketID string, viewers []*store.Session) {
	if s.Hub == nil {
		return
	}
	for _, sess := range viewers {
		if sess.SocketID == socketID {
			continue
		}
		data := s.Hub.SocketData(sess.SocketID)
		role := "viewer"
		if r, ok := data["role"].(string); ok && r != "" {
			role = r
		}
		payload := map[string]any{
			"viewerSocketId": sess.SocketID,
			"userId":         anyOrNil(userIDFromData(data)),
			"username":       usernameFromData(data),
			"role":           role,
		}
		if sess.GuestID != nil && *sess.GuestID != "" {
			payload["guestId"] = *sess.GuestID
		} else if gid := guestIDFromData(data); gid != nil {
			payload["guestId"] = *gid
		}
		s.Hub.EmitTo(socketID, "viewer-joined", payload)
	}
}

// sendExistingViewers 按房间在线列表补发其他观众（兼容旧调用）
func (s *Service) sendExistingViewers(ctx context.Context, sc *sio.Socket, roomID string) {
	viewers, err := s.Viewers(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[request-join] 读取在线观众失败: %v", err)
		return
	}
	s.sendExistingViewersList(sc.ID, viewers)
}

// joinSocketRoom 把连接加入 socket.io 房间；测试装配 fakeHub 时也走 Hub 记录
func (s *Service) joinSocketRoom(sc *sio.Socket, roomID string) {
	if s.Hub != nil {
		s.Hub.Join(sc.ID, roomID)
		return
	}
	if sc != nil {
		sc.Join(roomID)
	}
}

// leaveSocketRoom 把连接移出 socket.io 房间
func (s *Service) leaveSocketRoom(sc *sio.Socket, roomID string) {
	if s.Hub != nil {
		s.Hub.Leave(sc.ID, roomID)
		return
	}
	if sc != nil {
		sc.Leave(roomID)
	}
}

// leaveOtherRoomSessions 让连接在加入新房间前退出其当前所在的其他房间
func (s *Service) leaveOtherRoomSessions(ctx context.Context, sc *sio.Socket, targetRoomID string) error {
	own, err := s.ActiveSession(ctx, sc.ID)
	if err != nil || own == nil || own.RoomID == targetRoomID {
		return err
	}
	if own.Role != store.SessionRoleViewer {
		return nil
	}
	return s.departViewerSession(ctx, sc, own)
}

// departViewerSession 结束观众会话并清理房间级附属状态（广播组、Live2D、游客房管、语音）
// 与断线收尾保持同一口径，但不触发重连宽限或关房
func (s *Service) departViewerSession(ctx context.Context, sc *sio.Socket, sess *store.Session) error {
	if sess == nil {
		return nil
	}
	if _, err := s.Sessions.EndBySocket(ctx, sc.ID); err != nil {
		return err
	}
	s.perm.invalidate(sc.ID, sess.RoomID)
	s.detachVoiceRTC(sc.ID)
	s.clearGuestModerator(sc.ID)
	if s.Live2DRemove(sess.RoomID, sc.ID) && s.Hub != nil {
		s.Hub.EmitRoom(sess.RoomID, "live2d-patch", live2dPatchOut{
			RoomID: sess.RoomID, Rem: []string{sc.ID},
		})
	}
	s.leaveSocketRoom(sc, sess.RoomID)
	if sess.Role == store.SessionRoleViewer && s.Hub != nil {
		s.Hub.EmitRoom(sess.RoomID, "viewer-left", map[string]any{"viewerSocketId": sc.ID})
	}
	return nil
}

// Moderators 读取房间房管列表，解析失败按空列表处理
func (s *Service) Moderators(ctx context.Context, roomID string) []int64 {
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil || room == nil {
		return []int64{}
	}
	var ids []int64
	if room.Moderators != "" {
		if err := json.Unmarshal([]byte(room.Moderators), &ids); err != nil {
			return []int64{}
		}
	}
	if ids == nil {
		return []int64{}
	}
	return ids
}

func anyOrNil(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}

func usernameOr(sc *sio.Socket, fallback string) string {
	if u := socketUsername(sc); u != nil {
		return *u
	}
	return fallback
}

// usernameFromData 从 Hub.SocketData 快照里取显示名（昵称优先）
func usernameFromData(data map[string]any) string {
	return displayNameFromData(data)
}

func userIDFromData(data map[string]any) *int64 {
	switch n := data["userId"].(type) {
	case int64:
		return &n
	case float64:
		i := int64(n)
		return &i
	case int:
		i := int64(n)
		return &i
	}
	return nil
}

func approvedContains(raw string, userID int64) bool {
	if raw == "" {
		return false
	}
	var ids []int64
	if err := json.Unmarshal([]byte(raw), &ids); err != nil {
		return false
	}
	for _, id := range ids {
		if id == userID {
			return true
		}
	}
	return false
}

// bindDisconnect 注册断开连接回调
func (s *Service) bindDisconnect(sc *sio.Socket) {
	sc.OnDisconnect(func(reason string) {
		// 断线回调在传输读协程里触发，DB 往返会拖住收尾流程（连 close 帧都要等），所以另起协程
		go s.handleDisconnect(sc.ID, reason)
	})
}

func (s *Service) handleDisconnect(socketID, reason string) {
	ctx, cancel := handlerCtx()
	defer cancel()

	// 语音成员身份要在 EndSession 之前清：媒体层的连接身份挂在 socket 上，会话没了就找不到它
	s.detachVoiceRTC(socketID)

	sess, err := s.EndSession(ctx, socketID)
	if err != nil {
		s.Logger.Printf("[disconnect] 结束会话失败 %s: %v", socketID, err)
		return
	}
	// 游客房管按连接身份记账，连接断开即失效
	s.clearGuestModerator(socketID)
	if sess == nil {
		// 没进过房间的连接（只连了一下就断）没有会话要收尾
		return
	}

	// 悬浮层模型要在房主分支 return 之前清掉，否则房主的模型会一直挂在别人屏幕上
	if s.Live2DRemove(sess.RoomID, socketID) && s.Hub != nil {
		s.Hub.EmitRoom(sess.RoomID, "live2d-patch", live2dPatchOut{
			RoomID: sess.RoomID, Rem: []string{socketID},
		})
	}

	if sess.Role == store.SessionRoleSharer {
		// 房主断开：清 hostSocketId 但保留播放状态，服务器继续推算进度广播给观众
		if err := s.Playback.UpdateHostSocket(ctx, sess.RoomID, nil); err != nil {
			s.Logger.Printf("[disconnect] 清空房主 socket 失败 %s: %v", sess.RoomID, err)
		}
		s.logf("[disconnect] host control connection closed room=%s reason=%q", sess.RoomID, reason)
		s.hostControlDisconnected(ctx, sess.RoomID, socketID)
		return
	}

	if s.Hub != nil {
		// viewer-left 统一用 viewerSocketId 字段，混用字段名会让在线人数偶发不减少
		s.Hub.EmitRoom(sess.RoomID, "viewer-left", map[string]any{"viewerSocketId": socketID})
	}
}

func validRoomMode(mode string) bool {
	switch mode {
	case "screen-share", "watch-together", "listen-together":
		return true
	}
	return false
}

// uniqueRoomID 生成未占用的 8 位房间号
func (s *Service) uniqueRoomID(ctx context.Context) (string, error) {
	for i := 0; i < 20; i++ {
		id, err := randomRoomID()
		if err != nil {
			return "", err
		}
		exists, err := s.Rooms.Exists(ctx, id)
		if err != nil {
			return "", err
		}
		if !exists {
			return id, nil
		}
	}
	return "", errRoomIDExhausted
}

func randomRoomID() (string, error) {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	out := make([]byte, 8)
	for i, b := range buf {
		out[i] = roomIDAlphabet[int(b)%len(roomIDAlphabet)]
	}
	return string(out), nil
}
