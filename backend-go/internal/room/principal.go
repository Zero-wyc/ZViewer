package room

import (
	"encoding/json"

	"zviewer/backend/internal/sio"
)

// ConnectionKind 是连接的业务种类，握手鉴权时确定，之后不可变。
type ConnectionKind string

const (
	// ConnectionUser 是普通用户/游客连接，可参与房间业务。
	ConnectionUser ConnectionKind = "user"
	// ConnectionCLI 是本地 CLI 高画质代理连接，只能注册与查询代理信息。
	ConnectionCLI ConnectionKind = "cli"
)

// PrincipalDataKey 是强类型身份写入 socket.data 的键。
const PrincipalDataKey = "principal"

// Principal 是连接身份的单一事实源。
type Principal struct {
	Kind      ConnectionKind
	UserID    int64
	Role      string
	Username  string
	GuestID   string
	HasUserID bool
}

// UserPrincipal 构造登录用户或游客主体。
func UserPrincipal(userID int64, role, username, guestID string) Principal {
	if role == "" {
		role = RoleGuest
	}
	return Principal{
		Kind: ConnectionUser, UserID: userID, Role: role,
		Username: username, GuestID: guestID, HasUserID: true,
	}
}

// CLIPrincipal 构造 CLI 代理主体。
func CLIPrincipal() Principal {
	return Principal{Kind: ConnectionCLI}
}

// IsCLI 判断是否为 CLI 代理连接。
func (p Principal) IsCLI() bool { return p.Kind == ConnectionCLI }

// UserIDPtr 返回用户 ID 指针；CLI 连接或未携带用户 ID 时为 nil。
func (p Principal) UserIDPtr() *int64 {
	if p.Kind != ConnectionUser || !p.HasUserID {
		return nil
	}
	id := p.UserID
	return &id
}

// CanJoinRoom 判断主体是否有资格建立房间成员会话。
func (p Principal) CanJoinRoom() bool {
	if p.Kind != ConnectionUser {
		return false
	}
	return p.UserID > 0 || p.GuestID != ""
}

// DataPrincipal 从身份快照中解析主体；优先强类型主体，兼容旧形态数据。
func DataPrincipal(data map[string]any) Principal {
	if data == nil {
		return Principal{Kind: ConnectionUser, Role: RoleGuest}
	}
	if p, ok := data[PrincipalDataKey].(Principal); ok {
		if p.Kind == "" {
			p.Kind = ConnectionUser
		}
		if p.Role == "" {
			p.Role = RoleGuest
		}
		return p
	}
	if p, ok := data[PrincipalDataKey].(*Principal); ok && p != nil {
		return *p
	}
	if v, ok := data["isCliAgent"].(bool); ok && v {
		return CLIPrincipal()
	}
	role, _ := data["role"].(string)
	if role == "" {
		role = RoleGuest
	}
	username, _ := data["username"].(string)
	guestID, _ := data["guestId"].(string)
	userID, hasUserID := parseDataUserID(data["userId"])
	return Principal{
		Kind: ConnectionUser, UserID: userID, Role: role,
		Username: username, GuestID: guestID, HasUserID: hasUserID,
	}
}

func parseDataUserID(v any) (int64, bool) {
	switch n := v.(type) {
	case int64:
		return n, true
	case float64:
		return int64(n), true
	case int:
		return int64(n), true
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return i, true
		}
	}
	return 0, false
}

// SocketPrincipal 读取连接的强类型主体。
func SocketPrincipal(sc *sio.Socket) Principal {
	if sc == nil {
		return Principal{Kind: ConnectionUser, Role: RoleGuest}
	}
	if value, ok := sc.GetData(PrincipalDataKey); ok {
		if p, ok := value.(Principal); ok {
			return DataPrincipal(map[string]any{PrincipalDataKey: p})
		}
		if p, ok := value.(*Principal); ok && p != nil {
			return DataPrincipal(map[string]any{PrincipalDataKey: *p})
		}
	}
	// 兼容旧数据形态（测试夹具与旧连接对象）：只按已知键读取，保持加锁语义。
	data := map[string]any{}
	for _, key := range []string{"isCliAgent", "role", "userId", "username", "guestId"} {
		if value, ok := sc.GetData(key); ok {
			data[key] = value
		}
	}
	return DataPrincipal(data)
}
