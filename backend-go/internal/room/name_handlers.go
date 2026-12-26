package room

import (
	"encoding/json"
	"strings"
	"unicode/utf8"

	"zviewer/backend/internal/sio"
)

// 房间内昵称，与账号 username 分开：username 只作默认值，游客没有账号名
// 昵称只挂在 socket.data 不落库，重连时由前端从 localStorage 重新上报
const (
	displayNameKey    = "displayName"
	displayNameMaxLen = 20
)

// normalizeDisplayName 校验并规整昵称：去首尾空白，限制 1~20 个字符
func normalizeDisplayName(raw string) (string, bool) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", false
	}
	if utf8.RuneCountInString(name) > displayNameMaxLen {
		return "", false
	}
	// 折叠换行等空白，避免昵称把评论与成员列表撑成多行
	name = strings.Join(strings.Fields(name), " ")
	if name == "" {
		return "", false
	}
	return name, true
}

// socketDisplayName 取连接上的显示名，优先级为自设昵称、账号名、游客昵称
// 游客的 username 固定是 "guest"，故按 guestId 后缀生成昵称，同一连接内不变
func socketDisplayName(sc *sio.Socket) *string {
	if sc == nil {
		return nil
	}
	if value, _ := sc.GetData(displayNameKey); value != nil {
		if v, ok := value.(string); ok && v != "" {
			return &v
		}
	}
	if username := socketUsername(sc); username != nil && *username != RoleGuest {
		return username
	}
	if gid := socketGuestID(sc); gid != nil {
		name := guestDisplayName(*gid)
		return &name
	}
	return nil
}

// displayNameOr 取显示名，缺失时回退 fallback
func displayNameOr(sc *sio.Socket, fallback string) string {
	if name := socketDisplayName(sc); name != nil {
		return *name
	}
	return fallback
}

// displayNameFromData 从 Hub.SocketData 快照里取显示名（用于给新观众补发列表）
func displayNameFromData(data map[string]any) string {
	if v, ok := data[displayNameKey].(string); ok && v != "" {
		return v
	}
	if p := DataPrincipal(data); p.Kind != ConnectionCLI && p.Username != "" && p.Username != RoleGuest {
		return p.Username
	}
	if gid := guestIDFromData(data); gid != nil {
		return guestDisplayName(*gid)
	}
	return "未知用户"
}

// guestDisplayName 由 guestId 生成稳定的游客昵称
func guestDisplayName(guestID string) string {
	id := strings.TrimSpace(guestID)
	if len(id) > 4 {
		id = id[len(id)-4:]
	}
	id = strings.ToUpper(id)
	if id == "" {
		return "游客"
	}
	return "游客" + id
}

type setDisplayNamePayload struct {
	RoomID string `json:"roomId"`
	Name   string `json:"name"`
}

// bindDisplayName 注册「修改房间内昵称」事件
func (s *Service) bindDisplayName(sc *sio.Socket) {
	sc.On("set-display-name", func(args []json.RawMessage, ack func(...any)) {
		s.handleSetDisplayName(sc, args, ack)
	})
}

func (s *Service) handleSetDisplayName(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	payload, _ := decodePayload[setDisplayNamePayload](args)
	name, ok := normalizeDisplayName(payload.Name)
	if !ok {
		ackFail(ack, "昵称需为 1~20 个字符")
		return
	}
	sc.SetData(displayNameKey, name)

	// 已在房间里则广播改名，供其他端同步成员列表与评论名
	if s.Hub != nil {
		ctx, cancel := handlerCtx()
		defer cancel()
		if sess, err := s.ActiveSession(ctx, sc.ID); err == nil && sess != nil {
			if payload.RoomID == "" || payload.RoomID == sess.RoomID {
				s.Hub.EmitRoom(sess.RoomID, "viewer-renamed", map[string]any{
					"roomId":         sess.RoomID,
					"viewerSocketId": sc.ID,
					"username":       name,
				})
			}
		}
	}
	ackOK(ack, map[string]any{"name": name})
}
