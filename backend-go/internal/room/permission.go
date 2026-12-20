package room

import (
	"context"
	"encoding/json"
	"errors"

	"zviewer/backend/internal/store"
)

// 用户角色取值
const (
	RoleGuest = "guest"
	RoleUser  = "user"
	RoleAdmin = "admin"
	RoleRoot  = "root"
)

// CanCreateRoom 判断角色能否创建房间，由系统设置 roomCreationMode 决定
// guest 始终禁止，root 与 admin 始终允许，user 仅在 all-users 模式允许
func CanCreateRoom(role string, settings *store.SystemSettings) bool {
	if role == RoleGuest {
		return false
	}
	if role == RoleRoot || role == RoleAdmin {
		return true
	}
	if settings == nil {
		// 读不到设置时按默认的 admin-only 模式处理
		return false
	}
	return settings.RoomCreationMode == "all-users"
}

// IsRoomHost 判断 socket 是否为该房间的活跃房主（带 5s 缓存）
func (s *Service) IsRoomHost(ctx context.Context, socketID, roomID string) (bool, error) {
	key := permKey(socketID, roomID, "isRoomHost")
	if v, ok := s.perm.get(key); ok {
		return v, nil
	}
	sess, err := s.Sessions.FindActiveByRoomSocket(ctx, roomID, socketID)
	if err != nil {
		return false, err
	}
	result := sess != nil && sess.Role == store.SessionRoleSharer
	s.perm.set(key, result)
	return result, nil
}

// IsInRoom 判断 socket 是否在该房间内（任意角色，带 5s 缓存）
// join-room-panel（评论独立窗口）进来的连接没有 session，只有 data.panelRoomIds
// 该分支必须查在缓存之前并改判 canReadRoom，否则评论独立窗口发不出消息
func (s *Service) IsInRoom(ctx context.Context, socketID, roomID string) (bool, error) {
	if data := s.socketData(socketID); panelJoined(data, roomID) {
		return s.canReadRoom(ctx, roomID, data)
	}
	key := permKey(socketID, roomID, "isInRoom")
	if v, ok := s.perm.get(key); ok {
		return v, nil
	}
	sess, err := s.Sessions.FindActiveByRoomSocket(ctx, roomID, socketID)
	if err != nil {
		return false, err
	}
	result := sess != nil
	s.perm.set(key, result)
	return result, nil
}

// socketData 读连接上的身份数据；Hub 未装配或无此连接时返回 nil
func (s *Service) socketData(socketID string) map[string]any {
	if s.Hub == nil || socketID == "" {
		return nil
	}
	return s.Hub.SocketData(socketID)
}

// panelJoined 判断连接是否通过 join-room-panel 加入了该房间的评论面板
func panelJoined(data map[string]any, roomID string) bool {
	if data == nil || roomID == "" {
		return false
	}
	switch list := data["panelRoomIds"].(type) {
	case []string:
		for _, id := range list {
			if id == roomID {
				return true
			}
		}
	case []any:
		for _, item := range list {
			if id, ok := item.(string); ok && id == roomID {
				return true
			}
		}
	}
	return false
}

// canReadRoom 判断能否读取房间内容
//
// internal/api/movie.go#canReadRoom 是同一 TS 函数的另一份实现（房间层不能 import api）
// 改判定顺序时两边必须同步，否则会出现 REST 能读、socket 读不了
//
// root 与 owner 先放行，再要求房间 active，最后查未结束的会话；游客按 guestId 匹配
func (s *Service) canReadRoom(ctx context.Context, roomID string, data map[string]any) (bool, error) {
	if data == nil {
		return false, nil
	}
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			return false, nil
		}
		return false, err
	}
	principal := DataPrincipal(data)
	role := principal.Role
	userID := principal.UserID
	guestID := principal.GuestID

	if role == RoleRoot {
		return true, nil
	}
	if userID > 0 && room.OwnerUserID != nil && *room.OwnerUserID == userID {
		return true, nil
	}
	if room.Status != "active" {
		return false, nil
	}
	if userID == 0 && guestID == "" {
		return false, nil
	}
	return s.Rooms.HasActiveSession(ctx, roomID, userID, guestID)
}

// dataUserID 从 socket.data 里取 userId（缺失或类型不对时为 0）
func dataUserID(data map[string]any) int64 {
	return DataPrincipal(data).UserID
}

// IsRoomModerator 判断 socket 是否为该房间房管（带 5s 缓存）
// 名单存在 room.moderators（userId JSON 数组），房主不写入该名单，房主身份只看 sharer session
func (s *Service) IsRoomModerator(ctx context.Context, socketID, roomID string) (bool, error) {
	key := permKey(socketID, roomID, "isRoomModerator")
	if v, ok := s.perm.get(key); ok {
		return v, nil
	}
	uid := s.socketUserID(socketID)
	result := false
	if uid != nil && *uid > 0 {
		mods := s.Moderators(ctx, roomID)
		for _, id := range mods {
			if id == *uid {
				result = true
				break
			}
		}
	}
	// 游客房管的 userId 恒为 0，改按 socketId 判定，见 moderator_guest.go
	if !result {
		result = s.isGuestModerator(roomID, socketID)
	}
	s.perm.set(key, result)
	return result, nil
}

// IsRoomHostOrModerator 判断 socket 是否房主或房管（播放预览源用）
func (s *Service) IsRoomHostOrModerator(ctx context.Context, socketID, roomID string) (bool, error) {
	host, err := s.IsRoomHost(ctx, socketID, roomID)
	if err != nil {
		return false, err
	}
	if host {
		return true, nil
	}
	return s.IsRoomModerator(ctx, socketID, roomID)
}

// CanViewerPerform 判定房内某动作是否允许，读管理员设置页的权限矩阵
//
// 短路顺序不要重排
// 查 roomPermissionMatrix 中该动作的开关，未覆盖时按房管 ✓、admin ✓、user ✗；
// guest 一律拒绝
func (s *Service) CanViewerPerform(ctx context.Context, socketID, role, roomID, action string) (bool, error) {
	if host, err := s.IsRoomHost(ctx, socketID, roomID); err == nil && host {
		return true, nil
	} else if err != nil {
		return false, err
	}
	if role == RoleRoot {
		return true, nil
	}
	// Settings 可能为 nil（单测与最小装配），按矩阵未覆盖的默认值处理
	var settings *store.SystemSettings
	if s.Settings != nil {
		if row, err := s.Settings.Get(ctx); err == nil {
			settings = row
		}
	}
	isMod, err := s.IsRoomModerator(ctx, socketID, roomID)
	if err != nil {
		return false, err
	}
	if isMod {
		return matrixAllow(settings, action, "moderator"), nil
	}
	switch role {
	case RoleAdmin:
		return matrixAllow(settings, action, "admin"), nil
	case RoleUser:
		return matrixAllow(settings, action, "user"), nil
	}
	return false, nil
}

// matrixAllow 读矩阵开关，缺省按兼容默认值
func matrixAllow(settings *store.SystemSettings, action, field string) bool {
	if settings == nil || len(settings.RoomPermissionMatrix) == 0 {
		// 矩阵为空时房管与 admin 允许、user 拒绝
		return field != "user"
	}
	var matrix map[string]map[string]bool
	if err := json.Unmarshal(settings.RoomPermissionMatrix, &matrix); err != nil {
		return field != "user"
	}
	entry, ok := matrix[action]
	if !ok {
		return field != "user"
	}
	allowed, ok := entry[field]
	if !ok {
		return field != "user"
	}

	if field == "user" {
		return allowed
	}
	return allowed
}

// CanModeratorActOn 校验房管能否对该目标执行管理动作
//
// 直接作为 ack 的 message 下发
// 房主不走这里；游客（userID<=0）一律放行
func (s *Service) CanModeratorActOn(ctx context.Context, roomID string, targetUserID *int64, targetRole string) (string, error) {
	if targetRole == RoleRoot {
		return "不能对管理员操作", nil
	}
	if targetUserID == nil || *targetUserID <= 0 {
		return "", nil
	}
	room, roomErr := s.Rooms.FindByRoomID(ctx, roomID)
	if roomErr != nil && !errors.Is(roomErr, store.ErrRoomNotFound) {
		return "", roomErr
	}
	if room != nil && room.OwnerUserID != nil && *room.OwnerUserID == *targetUserID {
		return "不能对房主操作", nil
	}
	mods := s.Moderators(ctx, roomID)
	for _, id := range mods {
		if id == *targetUserID {
			return "不能对房管操作", nil
		}
	}
	return "", nil
}

// SetModerators 写房管名单并立刻失效该房间的权限缓存
// 不同步失效会留下 5s 旧结果，新晋房管操作被拒、被撤的人仍能操作
func (s *Service) SetModerators(ctx context.Context, roomID string, ids []int64) error {
	if err := s.Rooms.SetModerators(ctx, roomID, ids); err != nil {
		return err
	}
	s.perm.invalidate("", roomID)
	return nil
}

// IsMuted 判断用户是否在房间禁言名单里
func (s *Service) IsMuted(ctx context.Context, roomID string, userID int64) (bool, error) {
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if errors.Is(err, store.ErrRoomNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return idListContains(room.MutedViewers, userID), nil
}

// GetOrReactivateSharer 取当前 socket 的 sharer 会话，处理重连竞态
//
// 重连后先到的 update-room-mode 可能仍带旧 socketId 而查不到会话
// 调用者是 owner 或 root 时，把最新一条 sharer 会话改挂到当前 socket
func (s *Service) GetOrReactivateSharer(ctx context.Context, socketID, roomID string, userID int64, role string) (*store.Session, error) {
	s.memberMu.Lock()
	defer s.memberMu.Unlock()

	sess, err := s.Sessions.FindActiveByRoomSocket(ctx, roomID, socketID)
	if err != nil {
		return nil, err
	}
	if sess != nil && sess.Role == store.SessionRoleSharer {
		return sess, nil
	}

	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if errors.Is(err, store.ErrRoomNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if room.Status != "active" {
		return nil, nil
	}
	// 无主房间只允许正数登录用户接管；游客与 CLI 主体没有接管资格
	if room.OwnerUserID == nil {
		if role == RoleRoot {
			// root 不必取得归属，仅恢复主持
		} else if userID > 0 {
			claimed, claimErr := s.Rooms.ClaimOwner(ctx, roomID, userID)
			if claimErr != nil {
				return nil, claimErr
			}
			if !claimed {
				room, err = s.Rooms.FindByRoomID(ctx, roomID)
				if err != nil || room == nil {
					return nil, err
				}
			} else {
				owner := userID
				room.OwnerUserID = &owner
			}
		} else {
			return nil, nil
		}
	}
	isOwner := role == RoleRoot || (userID > 0 && room.OwnerUserID != nil && *room.OwnerUserID == userID)
	if !isOwner {
		return nil, nil
	}
	latest, err := s.Sessions.FindLatestByRoomRole(ctx, roomID, store.SessionRoleSharer)
	if err != nil || latest == nil {
		return nil, err
	}
	// 当前 socket 如果在本房间以观众身份在场，先结束旧会话再复用 sharer 会话
	if sess != nil {
		if _, err := s.endSessionsForSocketLocked(ctx, socketID, "switch"); err != nil {
			return nil, err
		}
	}
	if err := s.Sessions.UpdateReuse(ctx, latest.ID, userID, socketID); err != nil {
		return nil, err
	}
	if latest.SocketID != socketID && s.Hub != nil {
		s.Hub.Leave(latest.SocketID, roomID)
	}
	if s.Hub != nil {
		s.Hub.Join(socketID, roomID)
	}
	latest.SocketID = socketID
	latest.UserID = &userID
	latest.EndedAt = nil
	s.perm.invalidate(socketID, roomID)
	return latest, nil
}

// socketUserID 读取连接上的 userId（缺失视为游客）
func (s *Service) socketUserID(socketID string) *int64 {
	if s.Hub == nil {
		return nil
	}
	return userIDFromData(s.Hub.SocketData(socketID))
}

// ErrNotHost 表示当前 socket 不是该房间房主
var ErrNotHost = errors.New("无权限：仅房主可执行此操作")

// RequireHost 是 IsRoomHost 的便捷包装：不是房主时返回 ErrNotHost
func (s *Service) RequireHost(ctx context.Context, socketID, roomID string) error {
	ok, err := s.IsRoomHost(ctx, socketID, roomID)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotHost
	}
	return nil
}
