package room

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/whip"
)

// MaxModerators 是单房间房管人数上限
// 管理端 REST 与 socket 侧 appoint-moderator 必须共用这个上限，否则两边口径不一致
const MaxModerators = 10

// maxModerators 是包内别名，保持既有调用点不变
const maxModerators = MaxModerators

// pendingJoinKey 是「等待房主审批」记录写入连接 data 的键名。
// 记录带时间戳：离开页面很久后旧申请不能被房主误批准，把用户从当前房间拽走。
const pendingJoinKey = "pendingJoin"

// pendingJoinTTL 是待审批申请的有效期。
const pendingJoinTTL = 2 * time.Minute

type pendingJoin struct {
	RoomID      string
	RequestedAt time.Time
}

func newPendingJoin(roomID string) pendingJoin {
	return pendingJoin{RoomID: roomID, RequestedAt: time.Now()}
}

// validNow 判断申请是否属于该房间且仍在有效期内。
func (p pendingJoin) validNow(roomID string) bool {
	if p.RoomID == "" || roomID == "" || p.RoomID != roomID {
		return false
	}
	if p.RequestedAt.IsZero() {
		return false
	}
	elapsed := time.Since(p.RequestedAt)
	return elapsed >= -5*time.Second && elapsed <= pendingJoinTTL
}

func pendingJoinFromValue(value any) (pendingJoin, bool) {
	switch v := value.(type) {
	case pendingJoin:
		return v, true
	case *pendingJoin:
		if v != nil {
			return *v, true
		}
	}
	return pendingJoin{}, false
}

func pendingJoinFromData(data map[string]any) (pendingJoin, bool) {
	if data == nil {
		return pendingJoin{}, false
	}
	return pendingJoinFromValue(data[pendingJoinKey])
}

// bindViewerManagement 注册观众管理类事件
func (s *Service) bindViewerManagement(sc *sio.Socket) {
	sc.On("get-room-members", func(args []json.RawMessage, ack func(...any)) {
		s.handleGetRoomMembers(sc, args, ack)
	})
	sc.On("approve-join", func(args []json.RawMessage, ack func(...any)) {
		s.handleApproveJoin(sc, args, ack)
	})
	sc.On("reject-join", func(args []json.RawMessage, ack func(...any)) {
		s.handleRejectJoin(sc, args, ack)
	})
	sc.On("cancel-join", func(args []json.RawMessage, ack func(...any)) {
		s.handleCancelJoin(sc, args, ack)
	})
	sc.On("kick-viewer", func(args []json.RawMessage, ack func(...any)) {
		s.handleKickViewer(sc, args, ack)
	})
	sc.On("mute-viewer", func(args []json.RawMessage, ack func(...any)) {
		s.handleMuteViewer(sc, args, ack, true)
	})
	sc.On("unmute-viewer", func(args []json.RawMessage, ack func(...any)) {
		s.handleMuteViewer(sc, args, ack, false)
	})
	sc.On("transfer-host", func(args []json.RawMessage, ack func(...any)) {
		s.handleTransferHost(sc, args, ack)
	})
	sc.On("appoint-moderator", func(args []json.RawMessage, ack func(...any)) {
		s.handleAppointModerator(sc, args, ack)
	})
	sc.On("dismiss-moderator", func(args []json.RawMessage, ack func(...any)) {
		s.handleDismissModerator(sc, args, ack)
	})
}

type viewerSocketPayload struct {
	ViewerSocketID string `json:"viewerSocketId"`
}

// handleApproveJoin 批准观众加入，仅房主
// 与 request-join 共用 finalizeJoin，保证两条路径的补发状态完全一致。
func (s *Service) handleApproveJoin(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[viewerSocketPayload](args)
	sharer, err := s.SharerBySocketID(ctx, sc.ID)
	if err != nil {
		s.Logger.Printf("[approve-join] 校验房主失败: %v", err)
		ackFail(ack, "确认失败")
		return
	}
	if sharer == nil {
		ackFail(ack, "无权限确认")
		return
	}
	if s.Hub == nil || !s.Hub.Connected(payload.ViewerSocketID) {
		ackFail(ack, "观看者已断开连接")
		return
	}

	viewerData := s.Hub.SocketData(payload.ViewerSocketID)
	pending, ok := pendingJoinFromData(viewerData)
	if !ok || !pending.validNow(sharer.RoomID) {
		// 过期或房间不匹配的申请直接清掉，避免候选者反复看到陈旧申请
		s.Hub.DeleteSocketData(payload.ViewerSocketID, pendingJoinKey)
		ackFail(ack, "没有该房间的待审批申请")
		return
	}
	room, err := s.Rooms.FindByRoomID(ctx, sharer.RoomID)
	if errors.Is(err, store.ErrRoomNotFound) || (err == nil && room == nil) {
		ackFail(ack, "没有该房间的待审批申请")
		return
	}
	if err != nil {
		s.Logger.Printf("[approve-join] 读取房间失败: %v", err)
		ackFail(ack, "确认失败")
		return
	}

	uid := userIDFromData(viewerData)
	guestID := guestIDFromData(viewerData)
	err = s.finalizeJoin(ctx, payload.ViewerSocketID, room, uid, guestID, finalizeJoinOptions{
		withModerators: true,
	})
	if err != nil {
		s.Logger.Printf("[approve-join] 准入失败 %s: %v", payload.ViewerSocketID, err)
		if s.Hub != nil {
			s.Hub.DeleteSocketData(payload.ViewerSocketID, pendingJoinKey)
			s.Hub.EmitTo(payload.ViewerSocketID, "join-rejected", map[string]any{
				"roomId":  sharer.RoomID,
				"message": joinErrorMessage(err),
			})
		}
		ackJoinFailure(ack, err)
		return
	}

	// 批准的观众写入持久化白名单，刷新或切模式回来不必再等房主点一次
	if uid != nil && *uid > 0 {
		if approved := appendID(room.ApprovedViewers, *uid); approved != nil {
			if err := s.Rooms.SetApprovedViewers(ctx, sharer.RoomID, approved); err != nil {
				// 白名单写失败不回滚已成功的准入，只记日志
				s.Logger.Printf("[approve-join] 写入审批白名单失败 %s: %v", sharer.RoomID, err)
			}
		}
	}
	ackOK(ack, nil)
}

// handleRejectJoin 拒绝观众加入，仅房主
func (s *Service) handleRejectJoin(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[viewerSocketPayload](args)
	sharer, err := s.SharerBySocketID(ctx, sc.ID)
	if err != nil {
		s.Logger.Printf("[reject-join] 校验房主失败: %v", err)
		ackFail(ack, "拒绝失败")
		return
	}
	if sharer == nil {
		ackFail(ack, "无权限拒绝")
		return
	}
	if s.Hub == nil {
		ackFail(ack, "没有待审批申请")
		return
	}
	data := s.Hub.SocketData(payload.ViewerSocketID)
	pending, ok := pendingJoinFromData(data)
	if !ok || !pending.validNow(sharer.RoomID) {
		s.Hub.DeleteSocketData(payload.ViewerSocketID, pendingJoinKey)
		ackFail(ack, "没有待审批申请")
		return
	}
	s.Hub.DeleteSocketData(payload.ViewerSocketID, pendingJoinKey)
	s.Hub.EmitTo(payload.ViewerSocketID, "join-rejected", map[string]any{"roomId": sharer.RoomID})
	ackOK(ack, nil)
}

type cancelJoinPayload struct {
	RoomID string `json:"roomId"`
}

// handleCancelJoin 让观众离开加入页/切换房间时撤回自己的待审批申请。
func (s *Service) handleCancelJoin(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	payload, _ := decodePayload[cancelJoinPayload](args)
	if value, ok := sc.GetData(pendingJoinKey); ok {
		if pending, ok := pendingJoinFromValue(value); ok && (payload.RoomID == "" || payload.RoomID == pending.RoomID) {
			sc.DeleteData(pendingJoinKey)
		}
	}
	ackOK(ack, nil)
}

type kickViewerPayload struct {
	RoomID         string `json:"roomId"`
	ViewerSocketID string `json:"viewerSocketId"`
}

// handleKickViewer 踢出观众，房主或房管，房管受防篡权约束
func (s *Service) handleKickViewer(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[kickViewerPayload](args)
	allowed, err := s.CanViewerPerform(ctx, sc.ID, socketRole(sc), payload.RoomID, "kickViewer")
	if err != nil {
		s.Logger.Printf("[kick-viewer] 权限判定失败: %v", err)
		ackFail(ack, "踢人失败")
		return
	}
	if !allowed {
		ackFail(ack, "无权限：没有踢人权限")
		return
	}

	if denial := s.moderatorDenial(ctx, sc, payload.RoomID, payload.ViewerSocketID); denial != "" {
		ackFail(ack, denial)
		return
	}

	ok, err := s.kickViewer(ctx, payload.RoomID, payload.ViewerSocketID)
	if err != nil {
		s.Logger.Printf("[kick-viewer] 踢出失败: %v", err)
		ackFail(ack, "踢人失败")
		return
	}
	if !ok {
		ackFail(ack, "观众已不在房间")
		return
	}

	if s.Hub != nil {
		s.Hub.EmitRoom(payload.RoomID, "viewer-left", map[string]any{
			"roomId":         payload.RoomID,
			"viewerSocketId": payload.ViewerSocketID,
		})
	}
	ackOK(ack, nil)
}

// kickViewer 通知并断开目标观众，结束其会话并撤销其审批白名单。
// 顺序固定：先发 viewer-kicked，再结束会话；即使目标已断线也要清理残留会话与审批。
func (s *Service) kickViewer(ctx context.Context, roomID, viewerSocketID string) (bool, error) {
	target, err := s.Sessions.FindActiveByRoomSocket(ctx, roomID, viewerSocketID)
	if err != nil {
		return false, err
	}
	if target == nil || target.Role != store.SessionRoleViewer {
		return false, nil
	}
	if s.Hub != nil && s.Hub.Connected(viewerSocketID) {
		s.Hub.EmitTo(viewerSocketID, "viewer-kicked", map[string]any{
			"roomId": roomID,
			"reason": "房主已将您移出房间",
		})
	}
	if err := s.Sessions.EndByID(ctx, target.ID); err != nil {
		return false, err
	}
	s.perm.invalidate(viewerSocketID, roomID)
	if s.Hub != nil {
		s.Hub.Leave(viewerSocketID, roomID)
		s.Hub.Disconnect(viewerSocketID)
	}
	// 被踢出的已审批用户必须重新申请，否则刷新即可绕过房主决定
	if target.UserID != nil && *target.UserID > 0 {
		room, err := s.Rooms.FindByRoomID(ctx, roomID)
		if err != nil && !errors.Is(err, store.ErrRoomNotFound) {
			return true, nil
		}
		if room != nil {
			if next := removeListID(room.ApprovedViewers, *target.UserID); next != nil {
				if err := s.Rooms.SetApprovedViewers(ctx, roomID, next); err != nil {
					s.Logger.Printf("[kick-viewer] 撤销审批白名单失败 %s/%d: %v", roomID, *target.UserID, err)
				}
			}
		}
	}
	return true, nil
}

type muteViewerPayload struct {
	RoomID string `json:"roomId"`
	UserID int64  `json:"userId"`
}

// handleMuteViewer 禁言与解禁，房主或房管
// 两条路径校验不对称：
func (s *Service) handleMuteViewer(sc *sio.Socket, args []json.RawMessage, ack func(...any), mute bool) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[muteViewerPayload](args)
	allowed, err := s.CanViewerPerform(ctx, sc.ID, socketRole(sc), payload.RoomID, "muteViewer")
	if err != nil {
		s.Logger.Printf("[mute-viewer] 权限判定失败: %v", err)
		ackFail(ack, failMessage(mute))
		return
	}
	if !allowed {
		if mute {
			ackFail(ack, "无权限：没有禁言权限")
		} else {
			ackFail(ack, "无权限：没有解禁权限")
		}
		return
	}

	if mute {
		if payload.UserID <= 0 {
			ackFail(ack, "游客无法单独禁言，请使用踢出")
			return
		}
		host, hostErr := s.IsRoomHost(ctx, sc.ID, payload.RoomID)
		if hostErr != nil {
			s.Logger.Printf("[mute-viewer] 校验房主失败: %v", hostErr)
			ackFail(ack, "禁言失败")
			return
		}
		if !host {
			uid := payload.UserID
			denial, denialErr := s.CanModeratorActOn(ctx, payload.RoomID, &uid, "")
			if denialErr != nil {
				s.Logger.Printf("[mute-viewer] 防篡权校验失败: %v", denialErr)
				ackFail(ack, "禁言失败")
				return
			}
			if denial != "" {
				ackFail(ack, denial)
				return
			}
		}
	}

	if err := s.setMuted(ctx, payload.RoomID, payload.UserID, mute); err != nil {
		s.Logger.Printf("[mute-viewer] 写入禁言名单失败: %v", err)
		ackFail(ack, failMessage(mute))
		return
	}

	if s.Hub != nil {
		s.Hub.EmitRoom(payload.RoomID, "viewer-muted", map[string]any{
			"roomId": payload.RoomID,
			"userId": payload.UserID,
			"muted":  mute,
		})
	}
	ackOK(ack, nil)
}

func failMessage(mute bool) string {
	if mute {
		return "禁言失败"
	}
	return "解禁失败"
}

// setMuted 把 userId 加入或移出房间禁言名单
func (s *Service) setMuted(ctx context.Context, roomID string, userID int64, muted bool) error {
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if errors.Is(err, store.ErrRoomNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	list := parseIDList(room.MutedViewers)
	if muted {
		if !containsID(list, userID) {
			list = append(list, userID)
		}
	} else {
		filtered := make([]int64, 0, len(list))
		for _, id := range list {
			if id != userID {
				filtered = append(filtered, id)
			}
		}
		list = filtered
	}
	return s.Rooms.SetMutedViewers(ctx, roomID, list)
}

type transferHostPayload struct {
	RoomID         string `json:"roomId"`
	ViewerSocketID string `json:"viewerSocketId"`
}

// handleTransferHost 转交房主，仅房主
func (s *Service) handleTransferHost(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[transferHostPayload](args)
	host, err := s.IsRoomHost(ctx, sc.ID, payload.RoomID)
	if err != nil {
		s.Logger.Printf("[transfer-host] 校验房主失败: %v", err)
		ackFail(ack, "转交房主失败")
		return
	}
	if !host {
		ackFail(ack, "无权限：仅房主可转交")
		return
	}

	if s.Hub == nil || !s.Hub.Connected(payload.ViewerSocketID) {
		ackFail(ack, "目标观众已断开")
		return
	}
	targetData := s.Hub.SocketData(payload.ViewerSocketID)
	targetRole, _ := targetData["role"].(string)
	if targetRole == RoleGuest {
		ackFail(ack, "不能转交给游客账户")
		return
	}
	newOwnerUID := userIDFromData(targetData)
	if newOwnerUID == nil {
		ackFail(ack, "目标观众身份无效")
		return
	}

	nextModerators, err := s.transferHost(ctx, payload.RoomID, payload.ViewerSocketID, sc.ID, *newOwnerUID)
	if err != nil {
		s.Logger.Printf("[transfer-host] 转交失败: %v", err)
		ackFail(ack, "转交房主失败")
		return
	}

	s.Hub.EmitRoom(payload.RoomID, "host-transferred", map[string]any{
		"roomId":          payload.RoomID,
		"newHostSocketId": payload.ViewerSocketID,
		"oldHostSocketId": sc.ID,
		"newOwnerUserId":  *newOwnerUID,
	})
	if room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID); err == nil {
		s.Hub.EmitTo(payload.ViewerSocketID, "share-method-changed", map[string]any{"roomId": payload.RoomID, "shareMethod": room.ShareMethod, "streamKey": room.StreamKey})
		s.Hub.EmitTo(sc.ID, "share-method-changed", map[string]any{"roomId": payload.RoomID, "shareMethod": room.ShareMethod, "streamKey": nil})
	}

	// 新房主可能原本是游客房管，转交后必须清掉，否则多一个房管徽标
	s.removeGuestModerator(payload.RoomID, payload.ViewerSocketID)
	if nextModerators != nil {
		s.Hub.EmitRoom(payload.RoomID, "moderators-changed", s.moderatorEvent(payload.RoomID, nextModerators))
	} else {
		s.broadcastModerators(ctx, payload.RoomID, s.Moderators(ctx, payload.RoomID))
	}
	ackOK(ack, nil)
}

// transferHost 在事务里完成角色互换与 owner 迁移
// 返回清理后的房管名单，无变化时返回 nil，调用方据此决定是否广播
// 新房主若原本在房管名单里必须移除，否则前端会给房主多打一个房管徽标
func (s *Service) transferHost(ctx context.Context, roomID, newSocketID, oldSocketID string, newOwnerUID int64) ([]int64, error) {
	if newSocketID == oldSocketID || newOwnerUID <= 0 {
		return nil, ErrNoPermission
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var moderators string
	err = tx.QueryRowContext(ctx,
		`SELECT "moderators" FROM "room" WHERE "roomId" = ? AND "status" = 'active' LIMIT 1`, roomID).
		Scan(&moderators)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrRoomClosed
	}
	if err != nil {
		return nil, fmt.Errorf("读取房间失败: %w", err)
	}
	// Both updates must match live sessions in this room only.
	// 先降级旧房主再升级新房主：活跃 sharer 有唯一约束，顺序颠倒会在事务内撞唯一索引。
	result, err := tx.ExecContext(ctx,
		`UPDATE "session" SET "role" = ? WHERE "roomId" = ? AND "socketId" = ? AND "role" = ? AND "endedAt" IS NULL`,
		store.SessionRoleViewer, roomID, oldSocketID, store.SessionRoleSharer)
	if err != nil {
		return nil, fmt.Errorf("降级原房主失败: %w", err)
	}
	if count, err := result.RowsAffected(); err != nil || count != 1 {
		return nil, ErrNotHost
	}
	result, err = tx.ExecContext(ctx,
		`UPDATE "session" SET "role" = ? WHERE "roomId" = ? AND "socketId" = ? AND "role" = ? AND "userId" = ? AND "endedAt" IS NULL`,
		store.SessionRoleSharer, roomID, newSocketID, store.SessionRoleViewer, newOwnerUID)
	if err != nil {
		return nil, fmt.Errorf("升级新房主失败: %w", err)
	}
	if count, err := result.RowsAffected(); err != nil || count != 1 {
		return nil, ErrViewerGone
	}

	var nextModerators []int64
	if err == nil {
		current := parseIDList(moderators)
		encodedMods := moderators
		if containsID(current, newOwnerUID) {
			filtered := make([]int64, 0, len(current))
			for _, id := range current {
				if id != newOwnerUID {
					filtered = append(filtered, id)
				}
			}
			nextModerators = filtered
			encodedMods = encodeIDList(nextModerators)
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE "room" SET "ownerUserId" = ?, "moderators" = ?, "streamKey" = CASE WHEN "streamKey" IS NULL THEN NULL ELSE ? END, "updatedAt" = ?
			WHERE "roomId" = ?
		`, newOwnerUID, encodedMods, whip.GenerateStreamKey(), store.FormatSQLiteTime(time.Now()), roomID); err != nil {
			return nil, fmt.Errorf("更新房间归属失败: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	// 新旧房主的权限缓存必须立刻失效：旧的仍是 sharer 结果，新的还不是
	s.perm.invalidate(oldSocketID, roomID)
	s.perm.invalidate(newSocketID, roomID)
	return nextModerators, nil
}

type moderatorPayload struct {
	RoomID string `json:"roomId"`
	UserID int64  `json:"userId"`
	// SocketID 仅游客使用：游客 userId 恒为 0，只能按连接身份任命
	SocketID string `json:"socketId"`
}

// handleAppointModerator 任命房管，仅房主
func (s *Service) handleAppointModerator(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[moderatorPayload](args)
	host, err := s.IsRoomHost(ctx, sc.ID, payload.RoomID)
	if err != nil {
		s.Logger.Printf("[appoint-moderator] 校验房主失败: %v", err)
		ackFail(ack, "任命房管失败")
		return
	}
	if !host {
		ackFail(ack, "无权限：仅房主可任命房管")
		return
	}
	if payload.UserID <= 0 {
		s.appointGuestModerator(ctx, sc, payload, ack)
		return
	}

	room, err := s.Rooms.FindByRoomID(ctx, payload.RoomID)
	if err != nil && !errors.Is(err, store.ErrRoomNotFound) {
		s.Logger.Printf("[appoint-moderator] 读取房间失败: %v", err)
		ackFail(ack, "任命房管失败")
		return
	}
	if room != nil && room.OwnerUserID != nil && *room.OwnerUserID == payload.UserID {
		ackFail(ack, "房主无需任命")
		return
	}

	moderators := []int64{}
	if room != nil {
		moderators = s.Moderators(ctx, payload.RoomID)
	}
	if containsID(moderators, payload.UserID) {
		// 已在名单里则幂等成功，不带 data
		ackOK(ack, nil)
		return
	}

	inRoom, err := s.Sessions.FindActiveByRoomUser(ctx, payload.RoomID, payload.UserID)
	if err != nil {
		s.Logger.Printf("[appoint-moderator] 查询目标会话失败: %v", err)
		ackFail(ack, "任命房管失败")
		return
	}
	if inRoom == nil {
		ackFail(ack, "目标用户不在房间内")
		return
	}

	if len(moderators) >= maxModerators {
		ackFail(ack, fmt.Sprintf("房管人数已达上限（%d）", maxModerators))
		return
	}

	moderators = append(moderators, payload.UserID)
	if err := s.SetModerators(ctx, payload.RoomID, moderators); err != nil {
		s.Logger.Printf("[appoint-moderator] 写入房管名单失败: %v", err)
		ackFail(ack, "任命房管失败")
		return
	}

	s.broadcastModerators(ctx, payload.RoomID, moderators)
	ackOK(ack, s.moderatorEvent(payload.RoomID, moderators))
}

// appointGuestModerator 任命游客房管：游客 userId 恒为 0，按连接身份记在内存里
// 游客离开房间或断线即失效，见 moderator_guest.go
func (s *Service) appointGuestModerator(ctx context.Context, host *sio.Socket, payload moderatorPayload, ack func(...any)) {
	if payload.SocketID == "" {
		ackFail(ack, "不能任命游客为房管")
		return
	}
	if payload.SocketID == host.ID {
		ackFail(ack, "房主无需任命")
		return
	}
	sess, err := s.Sessions.FindActiveByRoomSocket(ctx, payload.RoomID, payload.SocketID)
	if err != nil {
		s.Logger.Printf("[appoint-moderator] 查询目标会话失败: %v", err)
		ackFail(ack, "任命房管失败")
		return
	}
	if sess == nil {
		ackFail(ack, "目标用户不在房间内")
		return
	}
	if sess.Role != store.SessionRoleViewer {
		ackFail(ack, "房主无需任命")
		return
	}
	if s.isGuestModerator(payload.RoomID, payload.SocketID) {
		ackOK(ack, nil)
		return
	}
	total := len(s.guestModerators(payload.RoomID)) + len(s.Moderators(ctx, payload.RoomID))
	if total >= maxModerators {
		ackFail(ack, fmt.Sprintf("房管人数已达上限（%d）", maxModerators))
		return
	}
	s.addGuestModerator(payload.RoomID, payload.SocketID)
	s.broadcastModerators(ctx, payload.RoomID, s.Moderators(ctx, payload.RoomID))
	ackOK(ack, s.moderatorEvent(payload.RoomID, s.Moderators(ctx, payload.RoomID)))
}

// dismissGuestModerator 撤销游客房管
func (s *Service) dismissGuestModerator(ctx context.Context, payload moderatorPayload, ack func(...any)) {
	if payload.SocketID == "" || !s.isGuestModerator(payload.RoomID, payload.SocketID) {
		ackOK(ack, nil)
		return
	}
	s.removeGuestModerator(payload.RoomID, payload.SocketID)
	s.broadcastModerators(ctx, payload.RoomID, s.Moderators(ctx, payload.RoomID))
	ackOK(ack, s.moderatorEvent(payload.RoomID, s.Moderators(ctx, payload.RoomID)))
}

// broadcastModerators 广播房管名单（登录用户与游客房管）
func (s *Service) broadcastModerators(ctx context.Context, roomID string, moderators []int64) {
	if s.Hub == nil {
		return
	}
	s.Hub.EmitRoom(roomID, "moderators-changed", s.moderatorEvent(roomID, moderators))
}

// handleDismissModerator 撤销房管，仅房主
func (s *Service) handleDismissModerator(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, _ := decodePayload[moderatorPayload](args)
	host, err := s.IsRoomHost(ctx, sc.ID, payload.RoomID)
	if err != nil {
		s.Logger.Printf("[dismiss-moderator] 校验房主失败: %v", err)
		ackFail(ack, "撤销房管失败")
		return
	}
	if !host {
		ackFail(ack, "无权限：仅房主可撤销房管")
		return
	}

	if payload.UserID <= 0 {
		s.dismissGuestModerator(ctx, payload, ack)
		return
	}

	moderators := s.Moderators(ctx, payload.RoomID)
	if !containsID(moderators, payload.UserID) {
		ackOK(ack, nil)
		return
	}
	next := make([]int64, 0, len(moderators))
	for _, id := range moderators {
		if id != payload.UserID {
			next = append(next, id)
		}
	}
	if err := s.SetModerators(ctx, payload.RoomID, next); err != nil {
		s.Logger.Printf("[dismiss-moderator] 写入房管名单失败: %v", err)
		ackFail(ack, "撤销房管失败")
		return
	}

	s.broadcastModerators(ctx, payload.RoomID, next)
	ackOK(ack, s.moderatorEvent(payload.RoomID, next))
}

// moderatorDenial 是房管对目标动手前的防篡权判定，房主不受限
// 返回空串表示放行，否则为拒绝原因，直接作为 ack 的 message 下发
func (s *Service) moderatorDenial(ctx context.Context, sc *sio.Socket, roomID, targetSocketID string) string {
	host, err := s.IsRoomHost(ctx, sc.ID, roomID)
	if err != nil || host {
		return ""
	}
	data := map[string]any{}
	if s.Hub != nil {
		data = s.Hub.SocketData(targetSocketID)
	}
	role := DataPrincipal(data).Role
	denial, err := s.CanModeratorActOn(ctx, roomID, userIDFromData(data), role)
	if err != nil {
		s.Logger.Printf("[viewer-management] 防篡权校验失败: %v", err)
		return ""
	}
	return denial
}

func guestIDFromData(data map[string]any) *string {
	p := DataPrincipal(data)
	if p.Kind == ConnectionCLI || p.GuestID == "" {
		return nil
	}
	guest := p.GuestID
	return &guest
}
