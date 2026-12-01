package realtime

import (
	"zviewer/backend/internal/sio"
)

// SocketHub 把 *sio.Server 适配成实时层需要的两种能力：realtime.Bus
// （REST 处理器向房间广播）与 room.Hub（房间生命周期广播、定向推送与踢人）。
//
// 两个接口的方法签名一致（EmitRoom），一个类型同时满足，上层只需注入一次
type SocketHub struct {
	srv *sio.Server
}

// NewSocketHub 构造适配器
func NewSocketHub(srv *sio.Server) *SocketHub { return &SocketHub{srv: srv} }

// EmitRoom 向房间内所有连接广播（对应 `io.to(roomId).emit()`）。
//
// 房间不存在时不报错
func (h *SocketHub) EmitRoom(roomID, event string, payload any) {
	if h == nil || h.srv == nil || roomID == "" {
		return
	}
	h.srv.To(roomID).Emit(event, payload)
}

// EmitRoomExcept 向房间内除指定连接外的所有连接广播（对应 `socket.to(roomId).emit()`）。
//
// p2p-mode-change 这类「我改了、通知别人」的事件必须走这条，用 EmitRoom 会让
// 发起端收到自己刚发的状态，前端做乐观更新时来回抖
func (h *SocketHub) EmitRoomExcept(roomID, exceptSocketID, event string, payload any) {
	if h == nil || h.srv == nil || roomID == "" {
		return
	}
	b := h.srv.To(roomID)
	if exceptSocketID != "" {
		if sc := h.srv.SocketByID(exceptSocketID); sc != nil {
			b = b.Except(sc)
		}
	}
	b.Emit(event, payload)
}

// EmitRoomExceptNoArgs 向房间内除指定连接外的连接发送一个无参数事件。
//
// 用 EmitRoomExcept 传 nil 会编成 `["event", null]`，客户端 handler 拿到的是
// null 而不是 undefined，按 `if (payload)` 判断的代码走法就不同了
func (h *SocketHub) EmitRoomExceptNoArgs(roomID, exceptSocketID, event string) {
	if h == nil || h.srv == nil || roomID == "" {
		return
	}
	b := h.srv.To(roomID)
	if exceptSocketID != "" {
		if sc := h.srv.SocketByID(exceptSocketID); sc != nil {
			b = b.Except(sc)
		}
	}
	b.Emit(event)
}

// EmitRoomNoArgs 向房间内所有连接发送一个无参数事件（对应 `io.to(roomId).emit('event')`）
func (h *SocketHub) EmitRoomNoArgs(roomID, event string) {
	if h == nil || h.srv == nil || roomID == "" {
		return
	}
	h.srv.To(roomID).Emit(event)
}

// EmitGlobal 向所有连接广播（对应 `io.emit()`）。
//
// CLI 代理上下线走这条：代理是服务器级资源，不隶属任何房间
func (h *SocketHub) EmitGlobal(event string, payload any) {
	if h == nil || h.srv == nil {
		return
	}
	h.srv.Emit(event, payload)
}

// EmitTo 只推给指定连接（对应 `io.to(socketId).emit()`）
func (h *SocketHub) EmitTo(socketID, event string, payload any) {
	if h == nil || h.srv == nil || socketID == "" {
		return
	}
	h.srv.To(socketID).Emit(event, payload)
}

// SocketIDs 返回房间内所有在线连接 ID
func (h *SocketHub) SocketIDs(roomID string) []string {
	if h == nil || h.srv == nil {
		return nil
	}
	socks := h.srv.RoomSockets(roomID)
	out := make([]string, 0, len(socks))
	for _, sc := range socks {
		out = append(out, sc.ID)
	}
	return out
}

// MemberCount 返回房间内连接数
func (h *SocketHub) MemberCount(roomID string) int {
	if h == nil || h.srv == nil || roomID == "" {
		return 0
	}
	return len(h.srv.RoomSockets(roomID))
}

// Connected 判断连接是否仍在线
func (h *SocketHub) Connected(socketID string) bool {
	if h == nil || h.srv == nil {
		return false
	}
	return h.srv.Connected(socketID)
}

// Leave 让连接退出房间但保持连接
func (h *SocketHub) Leave(socketID, roomID string) {
	if h == nil || h.srv == nil {
		return
	}
	if sc := h.srv.SocketByID(socketID); sc != nil {
		sc.Leave(roomID)
	}
}

// Join 让指定连接加入房间。
//
// 审批通过时由房主那条连接替观众加房间
func (h *SocketHub) Join(socketID, roomID string) {
	if h == nil || h.srv == nil || socketID == "" || roomID == "" {
		return
	}
	if sc := h.srv.SocketByID(socketID); sc != nil {
		sc.Join(roomID)
	}
}

// DeleteSocketData 清除连接上的 data 键（拒绝审批时清 pendingRoomId）
func (h *SocketHub) DeleteSocketData(socketID, key string) {
	if h == nil || h.srv == nil || socketID == "" {
		return
	}
	if sc := h.srv.SocketByID(socketID); sc != nil {
		sc.DeleteData(key)
	}
}

// SetSocketData 写入连接上的 data 键（用户名回填缓存用）
func (h *SocketHub) SetSocketData(socketID, key string, value any) {
	if h == nil || h.srv == nil || socketID == "" {
		return
	}
	if sc := h.srv.SocketByID(socketID); sc != nil {
		sc.SetData(key, value)
	}
}

// Disconnect 断开连接。
//
// 关闭房间时逐个踢人用它，先 leave 再 disconnect
func (h *SocketHub) Disconnect(socketID string) {
	if h == nil || h.srv == nil {
		return
	}
	if sc := h.srv.SocketByID(socketID); sc != nil {
		sc.Disconnect("io server disconnect")
	}
}

// SocketData 返回连接上的身份数据副本。
//
// 返回拷贝而不是原 map：读取方（房间列表补发）与写入方（鉴权中间件）
// 可能并发访问，直接交出 map 就是数据竞争
func (h *SocketHub) SocketData(socketID string) map[string]any {
	if h == nil || h.srv == nil {
		return nil
	}
	sc := h.srv.SocketByID(socketID)
	if sc == nil {
		return nil
	}
	return sc.DataSnapshot()
}
