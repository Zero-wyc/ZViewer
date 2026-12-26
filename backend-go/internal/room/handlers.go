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
	return SocketPrincipal(sc).UserIDPtr()
}

func socketRole(sc *sio.Socket) string {
	return SocketPrincipal(sc).Role
}

func socketUsername(sc *sio.Socket) *string {
	p := SocketPrincipal(sc)
	if p.Kind == ConnectionCLI || p.Username == "" {
		return nil
	}
	name := p.Username
	return &name
}

func socketGuestID(sc *sio.Socket) *string {
	p := SocketPrincipal(sc)
	if p.Kind == ConnectionCLI || p.GuestID == "" {
		return nil
	}
	guest := p.GuestID
	return &guest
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
// normalizeRoomPassword 统一密码输入：设置、建房与进房校验都必须用同一口径。
func normalizeRoomPassword(raw string) string {
	return strings.TrimSpace(raw)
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
	normalized := normalizeRoomPassword(password)
	if normalized == "" {
		return false, false
	}
	if err := bcrypt.CompareHashAndPassword([]byte(*room.Password), []byte(normalized)); err != nil {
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

// joinErrorMessage 把准入错误映射为直接可展示的文案。
func joinErrorMessage(err error) string {
	switch {
	case errors.Is(err, ErrAlreadyInRoom):
		return ErrAlreadyInRoom.Error()
	case errors.Is(err, ErrRoomFull):
		return "房间观看人数已达上限"
	case errors.Is(err, ErrRoomClosed):
		return "房间已关闭"
	case errors.Is(err, ErrViewerGone):
		return "观看者已断开连接"
	case errors.Is(err, ErrInvalidSubject):
		return "请先登录或获取游客身份"
	case errors.Is(err, ErrNoPermission):
		return "无权限"
	default:
		return "加入房间失败"
	}
}

// ackJoinFailure 把准入错误写回 ack，ALREADY_IN_ROOM 保留错误码供前端重试逻辑判断。
func ackJoinFailure(ack func(...any), err error) {
	if errors.Is(err, ErrAlreadyInRoom) {
		ackFailCode(ack, "ALREADY_IN_ROOM", ErrAlreadyInRoom.Error())
		return
	}
	ackFail(ack, joinErrorMessage(err))
}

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

// AttachSocket 把房间相关事件挂到一条普通用户连接上
// CLI 连接只能走 AttachCliAgent，这里再做一次防御性拦截
// 注册顺序固定：同一事件被多个模块认领时以先注册者为准，不能随意调换
func (s *Service) AttachSocket(sc *sio.Socket) {
	if SocketPrincipal(sc).IsCLI() {
		return
	}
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
	if previous, err := s.ActiveSession(ctx, sc.ID); err == nil && previous != nil {
		previousRoom := previous.RoomID
		if _, err := s.EndSession(ctx, sc.ID); err != nil {
			s.Logger.Printf("[create-room] 结束旧会话失败: %v", err)
		}
		s.CancelReconnectTimer(previousRoom)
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
		rawPassword = normalizeRoomPassword(*payload.Password)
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

	ackOK(ack, map[string]any{"roomId": roomID, "mode": mode})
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
	// 结束会话会完成：清 hostSocketId、移除 Live2D、广播 host-disconnected 并启动重连定时器
	if _, err := s.EndSession(ctx, sc.ID); err != nil {
		s.Logger.Printf("[host-leave] 结束会话失败: %v", err)
		ackFail(ack, "离开房间失败")
		return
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

// enterAsHost 以房主身份进入房间：注册会话并完成房主上线后的状态同步与广播。
// register-host 与 request-join 的房主自愈路径共用，避免两处行为漂移。
func (s *Service) enterAsHost(ctx context.Context, sc *sio.Socket, roomID string) (*HostResult, error) {
	principal := SocketPrincipal(sc)
	if principal.Kind != ConnectionUser || principal.UserID <= 0 || principal.Role == RoleGuest {
		return nil, nil
	}
	result, err := s.RegisterHost(ctx, sc.ID, roomID, principal.UserID)
	if err != nil || result == nil {
		return result, err
	}
	// 房主身份恢复即主持恢复：清掉无主持标记并通知房间
	s.clearHostless(roomID)
	if room, err := s.Rooms.FindByRoomID(ctx, roomID); err == nil && room != nil {
		s.sendStreamStatus(sc.ID, room)
	}
	// 同步 DB 影片到运行时状态并广播 movie-list
	if err := s.BroadcastMovieList(ctx, roomID); err != nil {
		s.Logger.Printf("[register-host] 广播影片列表失败: %v", err)
	}
	if s.Hub != nil {
		// sharer-ready 只发给别人：房主自己也收会让 viewer-events 监听器重复触发
		s.Hub.EmitRoomExcept(roomID, sc.ID, "sharer-ready", map[string]any{"roomId": roomID})
	}
	return result, nil
}

func hostResultPayload(result *HostResult) map[string]any {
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
	return data
}

func (s *Service) handleRegisterHost(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[registerHostPayload](args)
	// register-host 不带房间密码，只允许房间登记的所有者本人恢复；
	// 无主房间认领必须走 request-join（需先过房间密码），避免知道房号即可绕过密码当房主
	principal := SocketPrincipal(sc)
	if principal.Kind != ConnectionUser || principal.Role == RoleGuest || principal.UserID <= 0 {
		ackFail(ack, "房间不存在或无权限")
		return
	}
	room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID)
	if err != nil || room == nil || room.Status != "active" ||
		room.OwnerUserID == nil || *room.OwnerUserID != principal.UserID {
		ackFail(ack, "房间不存在或无权限")
		return
	}
	result, err := s.enterAsHost(ctx, sc, payload.RoomID)
	if err != nil {
		s.Logger.Printf("[register-host] 注册失败: %v", err)
		if errors.Is(err, ErrAlreadyInRoom) {
			ackJoinFailure(ack, err)
		} else {
			ackFail(ack, "恢复房主身份失败")
		}
		return
	}
	if result == nil {
		ackFail(ack, "房间不存在或无权限")
		return
	}
	s.sendMemberSnapshot(ctx, sc.ID, payload.RoomID)
	ackOK(ack, hostResultPayload(result))
}

// bindViewerJoin 注册观众进房与主动退房事件
func (s *Service) bindViewerJoin(sc *sio.Socket) {
	sc.On("request-join", func(args []json.RawMessage, ack func(...any)) {
		s.handleRequestJoin(sc, args, ack)
	})
	sc.On("leave-room", func(args []json.RawMessage, ack func(...any)) {
		s.handleLeaveRoom(sc, args, ack)
	})
}

type leaveRoomPayload struct {
	RoomID string `json:"roomId"`
}

// handleLeaveRoom 观众主动退出房间：结束会话、退出广播组并广播 viewer-left
// 与断线不同，连接仍保留，不触发重连宽限或关房；房主退出走 host-leave
func (s *Service) handleLeaveRoom(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[leaveRoomPayload](args)
	if payload.RoomID == "" {
		ackFail(ack, "缺少房间号")
		return
	}
	s.memberMu.Lock()
	defer s.memberMu.Unlock()

	sess, err := s.Sessions.FindActiveByRoomSocket(ctx, payload.RoomID, sc.ID)
	if err != nil {
		s.Logger.Printf("[leave-room] 查询会话失败: %v", err)
		ackFail(ack, "退出房间失败")
		return
	}
	if sess == nil {
		// 已经不在房（重复退出、仅面板连接）也保证退出广播组
		if s.Hub != nil {
			s.Hub.Leave(sc.ID, payload.RoomID)
		}
		ackOK(ack, nil)
		return
	}
	if sess.Role != store.SessionRoleViewer {
		ackFail(ack, "房主请使用离开房间")
		return
	}
	if _, err := s.endSessionsForSocketLocked(ctx, sc.ID, "leave"); err != nil {
		s.Logger.Printf("[leave-room] 退出失败 %s: %v", payload.RoomID, err)
		ackFail(ack, "退出房间失败")
		return
	}
	ackOK(ack, nil)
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
	principal := SocketPrincipal(sc)
	if !principal.CanJoinRoom() {
		ackFail(ack, "请先登录或获取游客身份")
		return
	}
	role := principal.Role
	uid := principal.UserIDPtr()

	room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID)
	if err != nil || room == nil {
		ackFail(ack, "房间不存在")
		return
	}
	if room.Status != "active" {
		ackFail(ack, "房间已关闭")
		return
	}

	// 房主刷新页面后 sessionStorage 标记丢失，会走观众流程
	// 这里按 owner 直接恢复成房主，否则刷新一次就变观众、房间里没人能控播
	userID := int64(0)
	if uid != nil {
		userID = *uid
	}
	isOwner := userID > 0 && room.OwnerUserID != nil && *room.OwnerUserID == userID
	isOrphan := userID > 0 && room.OwnerUserID == nil && role != RoleGuest
	if role != RoleGuest && (isOwner || isOrphan) {
		// 无主房间允许登录用户认领，但必须先过房间密码：否则知道房号就能跳过密码接管房间；
		// 已是登记所有者的恢复流程不需要再输密码
		if !isOwner {
			if ok, throttled := s.verifyJoinPassword(room, sc, uid, role, payload.Password); !ok {
				ackFail(ack, joinPasswordFailure(throttled))
				return
			}
		}
		hostResult, err := s.enterAsHost(ctx, sc, room.RoomID)
		if err != nil {
			if errors.Is(err, ErrAlreadyInRoom) {
				ackJoinFailure(ack, err)
				return
			}
			s.Logger.Printf("[request-join] 恢复房主失败: %v", err)
		} else if hostResult != nil {
			// 房主恢复也要下发成员快照，否则在线观众列表要等下一次广播或轮询
			s.sendMemberSnapshot(ctx, sc.ID, room.RoomID)
			ackOKMsg(ack, "已恢复房主身份", map[string]any{
				"mode":            hostResult.Mode,
				"shareMethod":     hostResult.ShareMethod,
				"name":            hostResult.Name,
				"streamKey":       hostResult.StreamKey,
				"requireApproval": hostResult.RequireApproval,
				"isHost":          true,
			})
			return
		}
	}

	// 密码校验：root 直接放行，其余走 bcrypt；空密码在 bcrypt 前直接拒绝，失败按房间与身份限流
	if ok, throttled := s.verifyJoinPassword(room, sc, uid, role, payload.Password); !ok {
		ackFail(ack, joinPasswordFailure(throttled))
		return
	}

	// 已经在这个房间里（重复 request-join）：直接成功，不新建会话
	if own, err := s.ActiveSession(ctx, sc.ID); err == nil && own != nil && own.RoomID == payload.RoomID {
		s.sendStreamStatus(sc.ID, room)
		ackOKMsg(ack, "已加入房间", map[string]any{
			"mode":        room.Mode,
			"shareMethod": room.ShareMethod,
			"streamKey":   room.StreamKey,
		})
		return
	}

	// A live OBS publisher can outlast the browser session. New approval
	// requests still require a connected host; existing grants remain valid.
	alreadyApproved := uid != nil && *uid > 0 && approvedContains(room.ApprovedViewers, *uid)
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
		if err := s.finalizeJoin(ctx, sc.ID, room, uid, socketGuestID(sc), finalizeJoinOptions{
			ack: ack, ackMessage: "已加入房间",
		}); err != nil {
			s.Logger.Printf("[request-join] 准入失败 %s: %v", room.RoomID, err)
			ackJoinFailure(ack, err)
		}
		return
	}

	// 需审批：已批准过的用户（持久化白名单）直接进，不必再等房主点一次
	if alreadyApproved {
		if err := s.finalizeJoin(ctx, sc.ID, room, uid, socketGuestID(sc), finalizeJoinOptions{
			withModerators: true, ack: ack, ackMessage: "已加入房间",
		}); err != nil {
			s.Logger.Printf("[request-join] 准入失败 %s: %v", room.RoomID, err)
			ackJoinFailure(ack, err)
		}
		return
	}

	sc.SetData(pendingJoinKey, newPendingJoin(room.RoomID))
	if s.Hub != nil && sharer != nil {
		s.Hub.EmitTo(sharer.SocketID, "join-request", map[string]any{
			"roomId":         room.RoomID,
			"viewerSocketId": sc.ID,
		})
	}
	ackOKMsg(ack, "等待分享端确认", map[string]any{
		"mode":        room.Mode,
		"shareMethod": room.ShareMethod,
		"streamKey":   room.StreamKey,
	})
}

// finalizeJoinOptions 控制收尾流程中的可选行为。
type finalizeJoinOptions struct {
	// withModerators 白名单与审批通过路径下发房管列表，供权限 UI 初始化
	withModerators bool
	ack            func(...any)
	ackMessage     string
}

// finalizeJoin 是免审批、白名单、审批通过三条加入路径唯一的收尾流程。
// 顺序固定：join-approved → movie-list → current-movie → 字幕 → viewer-joined → 在线观众 → （房管/成员快照）
func (s *Service) finalizeJoin(ctx context.Context, socketID string, room *store.Room, uid *int64, guestID *string, opts finalizeJoinOptions) error {
	if room == nil {
		return ErrRoomClosed
	}
	roomID := room.RoomID
	if _, err := s.AdmitViewer(ctx, socketID, roomID, uid, guestID); err != nil {
		return err
	}
	if s.Hub != nil {
		s.sendStreamStatus(socketID, room)
		s.Hub.EmitTo(socketID, "join-approved", map[string]any{
			"roomId":      roomID,
			"mode":        room.Mode,
			"shareMethod": room.ShareMethod,
			"name":        room.Name,
			"streamKey":   room.StreamKey,
			// 点片权限随进房载荷一起下发，观众无需在审批后再打一次可能 403 的 HTTP
			"permission": ParseMoviePermission(room.MoviePermission),
		})
		s.Hub.EmitTo(socketID, "movie-list", map[string]any{"roomId": roomID, "movies": s.Movies(roomID)})
		s.Hub.EmitTo(socketID, "current-movie", map[string]any{"roomId": roomID, "movieId": s.CurrentMovieID(roomID)})
		// 补发房主当前字幕：字幕只在房主变更时实时转发，中途加入的观众否则永远收不到
		// 优先发拆分的 subtitle-settings 与 subtitle-tracks，只有旧的整份缓存才发 subtitle-update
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

		data := s.Hub.SocketData(socketID)
		joined := map[string]any{
			"roomId":         roomID,
			"viewerSocketId": socketID,
			"userId":         anyOrNil(uid),
			"username":       usernameFromData(data),
			"role":           "viewer",
		}
		// 游客没有 userId，逐人点片权限按 guestId 记账，前端靠这个字段定位到人
		if guestID != nil && *guestID != "" {
			joined["guestId"] = *guestID
		}
		s.Hub.EmitRoom(roomID, "viewer-joined", joined)
		s.sendExistingViewersTo(ctx, socketID, roomID)
		if opts.withModerators {
			s.Hub.EmitTo(socketID, "moderators-changed", s.moderatorEvent(roomID, s.Moderators(ctx, roomID)))
		}
		s.sendMemberSnapshot(ctx, socketID, roomID)
	}
	if opts.ack != nil {
		data := map[string]any{
			"mode":        room.Mode,
			"shareMethod": room.ShareMethod,
			"streamKey":   room.StreamKey,
		}
		if opts.ackMessage != "" {
			ackOKMsg(opts.ack, opts.ackMessage, data)
		} else {
			ackOK(opts.ack, data)
		}
	}
	return nil
}

// sendExistingViewersTo 给新观众补发已在线的其他观众
// 新观众只能通过别人的 viewer-joined 感知后续加入者，看不到之前的，在线人数会一直是 1
func (s *Service) sendExistingViewersTo(ctx context.Context, socketID, roomID string) {
	viewers, err := s.Viewers(ctx, roomID)
	if err != nil {
		s.Logger.Printf("[request-join] 读取在线观众失败: %v", err)
		return
	}
	for _, sess := range viewers {
		if sess.SocketID == socketID {
			continue
		}
		data := s.Hub.SocketData(sess.SocketID)
		role := "viewer"
		if p := DataPrincipal(data); p.Role != "" && p.Role != RoleGuest {
			role = p.Role
		}
		s.Hub.EmitTo(socketID, "viewer-joined", map[string]any{
			"roomId":         roomID,
			"viewerSocketId": sess.SocketID,
			"userId":         anyOrNil(userIDFromData(data)),
			"username":       usernameFromData(data),
			"role":           role,
		})
	}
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
	return DataPrincipal(data).UserIDPtr()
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

	s.memberMu.Lock()
	defer s.memberMu.Unlock()
	if _, err := s.endSessionsForSocketLocked(ctx, socketID, reason); err != nil {
		s.Logger.Printf("[disconnect] 结束会话失败 %s: %v", socketID, err)
	}
	// 即使没有会话，也清掉可能残留的游客房管身份
	s.clearGuestModerator(socketID)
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
