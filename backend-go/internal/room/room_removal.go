package room

import (
	"context"
)

// DeleteRoomAndRelations 物理删除房间及其全部关联数据并通知房间内所有人
// 删除房间及其关联数据
//
// 软关闭（CloseAndNotify）只置 status='closed'，保留房间行与影片、评论、队列
// 物理删除会清掉 movie、comment、播放记忆、音乐队列、弹幕轨道与 meta，房间号可复用
//
// 顺序不能乱：先清内存，再落库级联（事务，含结束会话），最后广播 room-closed 并断开
// 先清内存是因为残留的心跳定时器会对着已删房间写回 DB 行
// 广播必须在删除之后，否则删除失败时客户端已退房、房间还在库里
func (s *Service) DeleteRoomAndRelations(ctx context.Context, roomID string) error {
	s.Delete(roomID)
	s.CancelReconnectTimer(roomID)
	s.perm.invalidate("", roomID)

	// 幂等：级联删除随后也会删掉同样的行，但内存脏标记必须现在消失
	// 否则下一次 FlushAllDirty 会把已删房间的基线写回库
	if s.Playback != nil {
		if err := s.Playback.Clear(ctx, roomID); err != nil && s.Logger != nil {
			s.Logger.Printf("[room] 清理播放记忆失败 %s: %v", roomID, err)
		}
	}
	if s.Music != nil {
		s.Music.Clear(ctx, roomID)
	}

	if err := s.Rooms.DeleteCascade(ctx, roomID); err != nil {
		return err
	}

	if s.Hub == nil {
		return nil
	}
	// 先广播再断开：只断连不广播，客户端会自动重连并继续拉流
	s.Hub.EmitRoom(roomID, "room-closed", map[string]any{"roomId": roomID})
	for _, id := range s.Hub.SocketIDs(roomID) {
		s.Hub.Leave(id, roomID)
		s.Hub.Disconnect(id)
	}
	return nil
}

// InvalidateRoomPermissions 立刻失效某房间的权限判定缓存，管理端重开房间后调用
// 不失效则缓存里 5s 的 isInRoom=false 会让观众在重开后仍被拒
func (s *Service) InvalidateRoomPermissions(roomID string) {
	s.perm.invalidate("", roomID)
}
