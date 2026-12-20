package room

import (
	"context"
	"errors"
	"time"

	"zviewer/backend/internal/store"
)

// 会话相关的业务错误，文案直接下发给客户端
// 这些文案经 ack 的 message 字段原样透给用户
var (
	ErrRoomClosed     = errors.New("房间已关闭")
	ErrViewerGone     = errors.New("观看者已断开连接")
	ErrRoomFull       = errors.New("房间观看人数已达上限")
	ErrNoPermission   = errors.New("无权限")
	ErrAlreadyInRoom  = errors.New("该账户已在此房间内，不能同时打开多个标签页")
	ErrInvalidSubject = errors.New("缺少有效身份")
)

// HostResult 是房主注册（首次或重连）后回给前端的信息
type HostResult struct {
	Mode            string
	ShareMethod     string
	Name            *string
	StreamKey       *string
	RequireApproval bool
	// Playback 为 nil 时 ack 里整个 playback 键消失
	Playback *Playback
}

// RegisterHost 注册房主，首次创建或断线重连
//
// 房间不存在、非 active、归属不匹配时都返回 (nil, nil)
// 调用方统一回绝为房间不存在或无权限，不向探测者暴露房间是否存在。
// 所有成员变更在同一把 memberMu 下完成，保证一条 socket 只有一条活跃会话。
func (s *Service) RegisterHost(ctx context.Context, socketID, roomID string, userID int64) (*HostResult, error) {
	if userID <= 0 {
		return nil, nil
	}
	s.memberMu.Lock()
	defer s.memberMu.Unlock()

	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			return nil, nil
		}
		return nil, err
	}
	if room.Status != "active" {
		return nil, nil
	}
	switch {
	case room.OwnerUserID == nil:
		claimed, err := s.Rooms.ClaimOwner(ctx, roomID, userID)
		if err != nil {
			return nil, err
		}
		if !claimed {
			// 并发接管失败：重新读取归属后再判定
			room, err = s.Rooms.FindByRoomID(ctx, roomID)
			if err != nil || room == nil || room.OwnerUserID == nil || *room.OwnerUserID != userID {
				return nil, nil
			}
		} else {
			owner := userID
			room.OwnerUserID = &owner
		}
	case *room.OwnerUserID != userID:
		return nil, nil
	}

	s.CancelReconnectTimer(roomID)
	s.clearStreamOffline(roomID)

	existing, err := s.Sessions.FindActiveByRoomRole(ctx, roomID, store.SessionRoleSharer)
	if err != nil {
		return nil, err
	}
	if existing != nil && existing.SocketID == socketID {
		// 同一连接重复注册：已是房主会话
	} else if existing != nil {
		// 重连复用既有 sharer 会话；同一账号的旧连接仍在线时按多标签拒绝
		if existing.UserID != nil && *existing.UserID == userID &&
			s.Hub != nil && s.Hub.Connected(existing.SocketID) {
			return nil, ErrAlreadyInRoom
		}
		// 目标连接如果还在别的房间（或本房间当观众），先结束它的旧会话
		if _, err := s.endSessionsForSocketLocked(ctx, socketID, "switch"); err != nil {
			return nil, err
		}
		oldSocket := existing.SocketID
		if err := s.Sessions.UpdateReuse(ctx, existing.ID, userID, socketID); err != nil {
			return nil, err
		}
		if oldSocket != socketID {
			if s.Hub != nil {
				s.Hub.Leave(oldSocket, roomID)
			}
			s.perm.invalidate(oldSocket, roomID)
		}
	} else {
		if err := s.checkAccountExclusivityLocked(ctx, roomID, userID, socketID); err != nil {
			return nil, err
		}
		if _, err := s.endSessionsForSocketLocked(ctx, socketID, "switch"); err != nil {
			return nil, err
		}
		if err := s.Sessions.Create(ctx, &store.Session{
			RoomID:   roomID,
			SocketID: socketID,
			Role:     store.SessionRoleSharer,
			UserID:   &userID,
		}); err != nil {
			return nil, err
		}
	}
	if s.Hub != nil {
		s.Hub.Join(socketID, roomID)
	}
	// session 变了，权限缓存必须立刻失效，否则重连后仍按旧会话判定
	s.perm.invalidate(socketID, roomID)

	if err := s.Rooms.TouchLastAccess(ctx, roomID); err != nil {
		return nil, err
	}
	if err := s.Playback.UpdateHostSocket(ctx, roomID, &socketID); err != nil {
		// 没有播放状态时只是没更新到，不影响房主上线
		s.Logger.Printf("[room] 更新房主 socket 失败 %s: %v", roomID, err)
	}

	// 优先用推算后的状态，房主刷新期间视频仍在播放；没有则退回内存缓存
	playback, err := s.Playback.Advanced(ctx, roomID)
	if err != nil {
		playback = s.GetPlayback(roomID)
	}

	return &HostResult{
		Mode:            room.Mode,
		ShareMethod:     room.ShareMethod,
		Name:            room.Name,
		StreamKey:       room.StreamKey,
		RequireApproval: room.RequireApproval,
		Playback:        playback,
	}, nil
}

// AdmitViewer 让观众进入房间，创建 viewer 会话
//
// 全部准入策略（主体有效性、房间状态、人数上限、同账号多端）与旧会话收尾
// 都在 memberMu 内完成，不在 handler 里重复判断。
func (s *Service) AdmitViewer(ctx context.Context, socketID, roomID string, userID *int64, guestID *string) (*store.Session, error) {
	s.memberMu.Lock()
	defer s.memberMu.Unlock()

	// 同连接重复申请同一房间：幂等返回现有会话
	existing, err := s.Sessions.FindActiveBySocket(ctx, socketID)
	if err != nil {
		return nil, err
	}
	if existing != nil && existing.RoomID == roomID {
		return existing, nil
	}

	if !validSubject(userID, guestID) {
		return nil, ErrInvalidSubject
	}

	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			return nil, ErrRoomClosed
		}
		return nil, err
	}
	if room.Status != "active" {
		return nil, ErrRoomClosed
	}
	if s.Hub != nil && !s.Hub.Connected(socketID) {
		return nil, ErrViewerGone
	}

	if uid := positiveUserID(userID); uid > 0 {
		if err := s.checkAccountExclusivityLocked(ctx, roomID, uid, socketID); err != nil {
			return nil, err
		}
	}

	// 先清幽灵再校验容量：切换房间前不能让“目标房间已满”把用户从旧房间踢出去
	viewers, err := s.activeViewerSessions(ctx, roomID)
	if err != nil {
		return nil, err
	}
	if int64(len(viewers)) >= room.MaxViewers {
		return nil, ErrRoomFull
	}

	if existing != nil {
		if _, err := s.endSessionsForSocketLocked(ctx, socketID, "switch"); err != nil {
			return nil, err
		}
	}

	// 只有游客（userId=0）才记 guestId，登录用户记了会让同账号多端判定走 guestId
	if userID != nil && *userID == 0 {
		// keep guestID
	} else {
		guestID = nil
	}
	sess, err := s.Sessions.AdmitViewer(ctx, store.AdmitViewerParams{
		RoomID:   roomID,
		SocketID: socketID,
		UserID:   userID,
		GuestID:  guestID,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrSessionRoomClosed):
			return nil, ErrRoomClosed
		case errors.Is(err, store.ErrSessionRoomFull):
			return nil, ErrRoomFull
		case errors.Is(err, store.ErrSessionConflict):
			return nil, ErrAlreadyInRoom
		default:
			return nil, err
		}
	}

	if err := s.Rooms.TouchLastAccess(ctx, roomID); err != nil {
		return nil, err
	}
	// 清掉待审批标记，只在新建会话时清，上面的早退路径不清
	// 不清则房主批准后再点拒绝仍会成功，reject-join 靠这个标记判断有无待审批申请
	if s.Hub != nil {
		s.Hub.DeleteSocketData(socketID, pendingJoinKey)
	}
	if s.Hub != nil {
		s.Hub.Join(socketID, roomID)
	}
	s.perm.invalidate(socketID, roomID)
	return sess, nil
}

func validSubject(userID *int64, guestID *string) bool {
	if userID != nil && *userID > 0 {
		return true
	}
	return guestID != nil && *guestID != ""
}

func positiveUserID(userID *int64) int64 {
	if userID == nil || *userID <= 0 {
		return 0
	}
	return *userID
}

// checkAccountExclusivityLocked 校验同账号单会话策略；调用方必须持有 memberMu。
func (s *Service) checkAccountExclusivityLocked(ctx context.Context, roomID string, userID int64, socketID string) error {
	if userID <= 0 || s.multiInstanceAllowed(ctx) {
		return nil
	}
	existing, err := s.Sessions.FindActiveByRoomUser(ctx, roomID, userID)
	if err != nil || existing == nil || existing.SocketID == socketID {
		return err
	}
	if s.Hub != nil && s.Hub.Connected(existing.SocketID) {
		return ErrAlreadyInRoom
	}
	// 旧连接已经断开但会话没清理：收尾后放行
	_, err = s.endSessionsForSocketLocked(ctx, existing.SocketID, "stale")
	return err
}

func (s *Service) multiInstanceAllowed(ctx context.Context) bool {
	if s.Settings == nil {
		return false
	}
	settings, err := s.Settings.Get(ctx)
	if err != nil || settings == nil {
		return false
	}
	return settings.RoomMultiInstanceLogin
}

// endSessionsForSocketLocked 结束该 socket 的全部活跃会话并完成对应房间的收尾广播。
// 调用方必须持有 memberMu。
func (s *Service) endSessionsForSocketLocked(ctx context.Context, socketID, reason string) ([]*store.Session, error) {
	// 语音成员身份要在结束会话之前清：媒体层的连接身份挂在 socket 上
	s.detachVoiceRTC(socketID)
	ended, err := s.Sessions.EndActiveBySocket(ctx, socketID)
	if err != nil {
		return nil, err
	}
	if len(ended) == 0 {
		return nil, nil
	}
	// 游客房管按连接身份记账，离开即失效
	s.clearGuestModerator(socketID)
	for _, sess := range ended {
		s.releaseSessionLocked(ctx, socketID, sess, reason)
	}
	return ended, nil
}

func (s *Service) releaseSessionLocked(ctx context.Context, socketID string, sess *store.Session, reason string) {
	roomID := sess.RoomID
	s.perm.invalidate(socketID, roomID)
	if s.Hub != nil {
		s.Hub.Leave(socketID, roomID)
	}
	// 悬浮层模型要清掉，否则房主的模型会一直挂在别人屏幕上
	if s.Live2DRemove(roomID, socketID) && s.Hub != nil {
		s.Hub.EmitRoom(roomID, "live2d-patch", live2dPatchOut{
			RoomID: roomID, Rem: []string{socketID},
		})
	}
	if sess.Role == store.SessionRoleSharer {
		// 房主断开/离开：清 hostSocketId 但保留播放状态，服务器继续推算进度广播给观众
		if err := s.Playback.UpdateHostSocket(ctx, roomID, nil); err != nil {
			s.Logger.Printf("[disconnect] 清空房主 socket 失败 %s: %v", roomID, err)
		}
		s.logf("[disconnect] host control connection closed room=%s reason=%q", roomID, reason)
		s.hostControlDisconnected(ctx, roomID, socketID)
		return
	}
	if s.Hub != nil {
		s.Hub.EmitRoom(roomID, "viewer-left", map[string]any{
			"roomId":         roomID,
			"viewerSocketId": socketID,
		})
	}
}

// EndSession 结束某 socket 的活跃会话并完成退房收尾
//
// 返回 nil 表示该 socket 本来就不在任何房间（重复断线回调、未进房就断开）
func (s *Service) EndSession(ctx context.Context, socketID string) (*store.Session, error) {
	s.memberMu.Lock()
	defer s.memberMu.Unlock()
	ended, err := s.endSessionsForSocketLocked(ctx, socketID, "leave")
	if err != nil || len(ended) == 0 {
		return nil, err
	}
	return ended[0], nil
}

// Viewers 返回房间内在线观众会话
// 与准入同一口径，过滤掉 socket 已断开的幽灵记录，否则新进来的人会看到早已离开的名字
func (s *Service) Viewers(ctx context.Context, roomID string) ([]*store.Session, error) {
	return s.activeViewerSessions(ctx, roomID)
}

// activeViewerSessions 返回真正还在线的观众会话，并结束 socket 已断开的幽灵会话
//
// session 表是准入的事实源，但收尾依赖 socket 断开回调：进程被 kill、代理吞掉
// FIN、机器休眠时回调不会跑，endedAt 一直停在 NULL，这些人继续占着 maxViewers 名额
//
// Hub 为空（离线脚本与单测）时不做在线过滤，保持纯 DB 语义
func (s *Service) activeViewerSessions(ctx context.Context, roomID string) ([]*store.Session, error) {
	viewers, err := s.Sessions.ListActiveByRoomRole(ctx, roomID, store.SessionRoleViewer)
	if err != nil {
		return nil, err
	}
	if s.Hub == nil {
		return viewers, nil
	}
	live := viewers[:0]
	for _, viewer := range viewers {
		if s.Hub.Connected(viewer.SocketID) {
			live = append(live, viewer)
			continue
		}
		if err := s.Sessions.EndByID(ctx, viewer.ID); err != nil {
			// 清理失败则仍算在场，宁可拒之门外也不超员
			s.Logger.Printf("[room] 清理离线观众会话失败 %s/%d: %v", roomID, viewer.ID, err)
			live = append(live, viewer)
			continue
		}
		if s.Hub != nil {
			s.Hub.Leave(viewer.SocketID, roomID)
		}
		s.perm.invalidate(viewer.SocketID, roomID)
	}
	return live, nil
}

// Sharer 返回房间内活跃房主会话（无则 nil）
func (s *Service) Sharer(ctx context.Context, roomID string) (*store.Session, error) {
	return s.Sessions.FindActiveByRoomRole(ctx, roomID, store.SessionRoleSharer)
}

// ViewerCount 返回房间内活跃观众数，不含房主
// 与准入同一口径，否则会出现显示 0 人、进去却说满了
func (s *Service) ViewerCount(ctx context.Context, roomID string) (int64, error) {
	viewers, err := s.activeViewerSessions(ctx, roomID)
	if err != nil {
		return 0, err
	}
	return int64(len(viewers)), nil
}

// OnlineViewerCounts 批量返回每个房间真正在线的观众数，口径同 activeViewerSessions
// 房间列表一次查几十个房间，逐个查会变成 N+1；幽灵会话也在这里回收
func (s *Service) OnlineViewerCounts(ctx context.Context, roomIDs []string) (map[string]int64, error) {
	counts := make(map[string]int64, len(roomIDs))
	active, err := s.Sessions.ListActiveByRooms(ctx, roomIDs)
	if err != nil {
		return nil, err
	}
	for _, sess := range active {
		if sess.Role != store.SessionRoleViewer {
			continue
		}
		if s.Hub != nil && !s.Hub.Connected(sess.SocketID) {
			if err := s.Sessions.EndByID(ctx, sess.ID); err != nil {
				s.Logger.Printf("[room] 清理离线观众会话失败 %s/%d: %v",
					sess.RoomID, sess.ID, err)
				counts[sess.RoomID]++
				continue
			}
			s.perm.invalidate(sess.SocketID, sess.RoomID)
			continue
		}
		counts[sess.RoomID]++
	}
	return counts, nil
}

// IsSharerOnline 判断房主是否在线
func (s *Service) IsSharerOnline(ctx context.Context, roomID string) (bool, error) {
	sharer, err := s.Sharer(ctx, roomID)
	return sharer != nil, err
}

// RecentSharer 返回视为在场的房主会话
// 房主已断开但结束时间在 maxAge 内仍算在场，短暂掉线时观众还能进房
func (s *Service) RecentSharer(ctx context.Context, roomID string, maxAge time.Duration) (*store.Session, error) {
	sess, err := s.Sessions.FindLatestByRoomRole(ctx, roomID, store.SessionRoleSharer)
	if err != nil || sess == nil {
		return nil, err
	}
	if sess.EndedAt == nil {
		return sess, nil
	}
	if time.Since(*sess.EndedAt) <= maxAge {
		return sess, nil
	}
	return nil, nil
}

// ActiveSessionByUser 查同一用户在同一房间的活跃会话（游客返回 nil）
func (s *Service) ActiveSessionByUser(ctx context.Context, roomID string, userID *int64) (*store.Session, error) {
	if userID == nil {
		return nil, nil
	}
	return s.Sessions.FindActiveByRoomUser(ctx, roomID, *userID)
}

// ActiveSession 查某 socket 当前的活跃会话（跨房间）
func (s *Service) ActiveSession(ctx context.Context, socketID string) (*store.Session, error) {
	return s.Sessions.FindActiveBySocket(ctx, socketID)
}

// SharerBySocketID 按 socket 查它作为房主的活跃会话（跨房间）
func (s *Service) SharerBySocketID(ctx context.Context, socketID string) (*store.Session, error) {
	sess, err := s.Sessions.FindActiveBySocket(ctx, socketID)
	if err != nil || sess == nil {
		return nil, err
	}
	if sess.Role != store.SessionRoleSharer {
		return nil, nil
	}
	return sess, nil
}
