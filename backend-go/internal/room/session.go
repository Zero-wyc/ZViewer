package room

import (
	"context"
	"errors"
	"time"

	"zviewer/backend/internal/store"
)

// 会话相关的业务错误。文案与 Node 抛出的 Error.message 一致——
// 这些文案会经 ack 的 message 字段原样透给用户。
var (
	ErrRoomClosed   = errors.New("房间已关闭")
	ErrViewerGone   = errors.New("观看者已断开连接")
	ErrRoomFull     = errors.New("房间观看人数已达上限")
	ErrNoPermission = errors.New("无权限")
)

// HostResult 是房主注册（首次或重连）后回给前端的信息。
type HostResult struct {
	Mode            string
	ShareMethod     string
	Name            *string
	StreamKey       *string
	RequireApproval bool
	// Playback 为 nil 时 ack 里整个 playback 键消失（复刻 undefined）。
	Playback *Playback
}

// RegisterHost 注册房主（首次创建或断线重连）。
//
// 房间不存在 / 非 active / 归属不匹配时返回 (nil, nil)：调用方按
// 「房间不存在或无权限」统一回绝，不区分具体原因（与 Node 一致，
// 避免把「房间存在但不是你的」暴露给探测者）。
func (s *Service) RegisterHost(ctx context.Context, socketID, roomID string, userID int64) (*HostResult, error) {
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
	// ownerUserId 为 null 的房间（游客创建后升级登录、或历史数据）允许
	// 任何非游客用户接管：把当前用户写成 owner。
	if room.OwnerUserID != nil && *room.OwnerUserID != userID {
		return nil, nil
	}
	if room.OwnerUserID == nil {
		uid := userID
		if err := s.Rooms.SetOwner(ctx, roomID, &uid); err != nil {
			return nil, err
		}
	}

	s.CancelReconnectTimer(roomID)
	s.clearStreamOffline(roomID)

	// 复用已有 sharer 会话（重连场景），否则新建。
	existing, err := s.Sessions.FindActiveByRoomRole(ctx, roomID, store.SessionRoleSharer)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		if err := s.Sessions.UpdateReuse(ctx, existing.ID, userID, socketID); err != nil {
			return nil, err
		}
	} else {
		if err := s.Sessions.Create(ctx, &store.Session{
			RoomID:   roomID,
			SocketID: socketID,
			Role:     store.SessionRoleSharer,
			UserID:   &userID,
		}); err != nil {
			return nil, err
		}
	}
	// session 变了，权限缓存必须立刻失效（否则重连后仍按旧会话判定）。
	s.perm.invalidate(socketID, roomID)

	if err := s.Rooms.TouchLastAccess(ctx, roomID); err != nil {
		return nil, err
	}
	if err := s.Playback.UpdateHostSocket(ctx, roomID, &socketID); err != nil {
		// 没有播放状态时这里只是「没更新到」，不影响房主上线。
		s.Logger.Printf("[room] 更新房主 socket 失败 %s: %v", roomID, err)
	}

	// 优先用推算后的状态（房主刷新期间视频仍在「播放」），没有则退回内存缓存。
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

// AdmitViewer 让观众进入房间（创建 viewer 会话）。
//
// 同房间的准入是**串行**的：人数上限校验与插入之间若有并发，
// 两个请求会同时读到 n-1 然后双双通过，房间就超员了。Node 侧用
// Promise 链做同一件事，这里换成互斥锁。
func (s *Service) AdmitViewer(ctx context.Context, socketID, roomID string, userID *int64, guestID *string) (*store.Session, error) {
	s.admitMu.Lock()
	defer s.admitMu.Unlock()

	existing, err := s.Sessions.FindActiveByRoomSocket(ctx, roomID, socketID)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return existing, nil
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
	viewers, err := s.activeViewerSessions(ctx, roomID)
	if err != nil {
		return nil, err
	}
	// 注意 `>=`：maxViewers=1 时第一个人进来前 count=0，允许；第二个人时
	// count=1 就已经满了。
	if int64(len(viewers)) >= room.MaxViewers {
		return nil, ErrRoomFull
	}

	if err := s.Rooms.TouchLastAccess(ctx, roomID); err != nil {
		return nil, err
	}

	sess := &store.Session{
		RoomID:   roomID,
		SocketID: socketID,
		Role:     store.SessionRoleViewer,
		UserID:   userID,
	}
	// 只有游客（userId=0）才记 guestId；登录用户记了也没用，
	// 反而会让「同账号多端」判定按 guestId 走。
	if userID != nil && *userID == 0 {
		sess.GuestID = guestID
	}
	if err := s.Sessions.Create(ctx, sess); err != nil {
		return nil, err
	}
	// 清掉待审批标记。Node 侧 admitViewer 里也是**只在新建成会话时**清
	// （上面的「已在房间」早退路径不清）。不清的话房主批准之后再点「拒绝」
	// 仍然会成功——reject-join 就是靠这个标记判断有没有待审批申请。
	if s.Hub != nil {
		s.Hub.DeleteSocketData(socketID, pendingRoomIDKey)
	}
	s.perm.invalidate(socketID, roomID)
	return sess, nil
}

// EndSession 结束某 socket 的活跃会话。
//
// 返回 nil 表示该 socket 本来就不在任何房间里（重复断线回调、未进房就断开）。
func (s *Service) EndSession(ctx context.Context, socketID string) (*store.Session, error) {
	sess, err := s.Sessions.FindActiveBySocket(ctx, socketID)
	if err != nil || sess == nil {
		return nil, err
	}
	if _, err := s.Sessions.EndBySocket(ctx, socketID); err != nil {
		return nil, err
	}
	s.perm.invalidate(socketID, "")
	return sess, nil
}

// Viewers 返回房间内**在线**观众会话。
//
// 与准入同一口径：补发成员列表、房主端观众列表都必须过滤掉 socket 已经
// 不在了的幽灵记录，否则新进来的人会看到一屏早就离开的名字。
func (s *Service) Viewers(ctx context.Context, roomID string) ([]*store.Session, error) {
	return s.activeViewerSessions(ctx, roomID)
}

// activeViewerSessions 返回房间内**确实还在线**的观众会话，并顺手结束
// socket 早就不在了的「幽灵会话」。
//
// 为什么不直接 COUNT：session 表是准入的事实源，但它的收尾依赖 socket
// 断开回调。进程被 kill、代理吞掉 FIN、机器休眠时回调压根不会跑，endedAt
// 就永远停在 NULL。这些人早就不在房间了，却继续占着 maxViewers 名额——
// 表现正是「房间明明没人，进去却说人数已满」，而且列表页还显示着他们。
//
// Hub 为空（离线脚本 / 单元测试）时不做在线过滤，保持原来的纯 DB 语义。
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
			// 清理失败就把它继续算作在场：宁可保守拒绝，也别放进来超员。
			s.Logger.Printf("[room] 清理离线观众会话失败 %s/%d: %v", roomID, viewer.ID, err)
			live = append(live, viewer)
			continue
		}
		s.perm.invalidate(viewer.SocketID, roomID)
	}
	return live, nil
}

// Sharer 返回房间内活跃房主会话（无则 nil）。
func (s *Service) Sharer(ctx context.Context, roomID string) (*store.Session, error) {
	return s.Sessions.FindActiveByRoomRole(ctx, roomID, store.SessionRoleSharer)
}

// ViewerCount 返回房间内活跃观众数（不含房主）。
//
// 与准入用同一个口径（activeViewerSessions）：列表显示的人数必须和
// 「还能不能进」一致，否则会出现「显示 0 人、进去却说满了」。
func (s *Service) ViewerCount(ctx context.Context, roomID string) (int64, error) {
	viewers, err := s.activeViewerSessions(ctx, roomID)
	if err != nil {
		return 0, err
	}
	return int64(len(viewers)), nil
}

// OnlineViewerCounts 批量返回每个房间真正在线的观众数。
//
// 和 activeViewerSessions 同一口径，只是把批量查询做掉：房间列表一次几十
// 个房间，逐个查会变成 N+1。离线的幽灵会话也在这里顺手回收，下次刷新
// 列表时数字就归位了。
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

// IsSharerOnline 判断房主是否在线。
func (s *Service) IsSharerOnline(ctx context.Context, roomID string) (bool, error) {
	sharer, err := s.Sharer(ctx, roomID)
	return sharer != nil, err
}

// RecentSharer 返回「视为在场」的房主会话。
//
// 房主已断开但结束时间在 maxAge 内时仍算在场：观众在房主短暂掉线时
// 应该还能进房间看到内容，而不是被一句「分享端不在线」挡在门外。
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

// ActiveSessionByUser 查同一用户在同一房间的活跃会话（游客返回 nil）。
func (s *Service) ActiveSessionByUser(ctx context.Context, roomID string, userID *int64) (*store.Session, error) {
	if userID == nil {
		return nil, nil
	}
	return s.Sessions.FindActiveByRoomUser(ctx, roomID, *userID)
}

// ActiveSession 查某 socket 当前的活跃会话（跨房间）。
func (s *Service) ActiveSession(ctx context.Context, socketID string) (*store.Session, error) {
	return s.Sessions.FindActiveBySocket(ctx, socketID)
}

// SharerBySocketID 按 socket 查它作为房主的活跃会话（跨房间）。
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
