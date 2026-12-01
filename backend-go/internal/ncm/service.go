package ncm

import (
	"context"
	"database/sql"
	"strconv"

	"zviewer/backend/internal/store"
)

// Service 是网易云服务层：接口调用、凭证与业务编排
//
// /api/music/ncm/* 与音质解析都落在本进程内，没有独立服务地址
type Service struct {
	api   *api
	Creds *store.NcmCredentials
	Rooms *store.Rooms
}

// NewService 构造服务
func NewService(conn *sql.DB) *Service {
	return &Service{
		api:   newAPI(),
		Creds: store.NewNcmCredentials(conn),
		Rooms: store.NewRooms(conn),
	}
}

// LoadCredential 读取用户持久化的网易云凭证，游客或未登录返回 (nil, nil)
func (s *Service) LoadCredential(ctx context.Context, userID int64) (*store.NcmCredential, error) {
	if userID <= 0 {
		return nil, nil
	}
	return s.Creds.FindByUserID(ctx, userID)
}

// CredentialForRequest 是凭证回退链：当前用户 → 房主（请求带 roomId 时）
//
// 房主登录网易云后全房间可播 VIP：观众没有凭证时借用房主的凭证解析直链，
// /stream 与 /song-quality 共用
func (s *Service) CredentialForRequest(ctx context.Context, userID int64, roomID string) (*store.NcmCredential, error) {
	credential, err := s.LoadCredential(ctx, userID)
	if err != nil || credential != nil {
		return credential, err
	}
	if roomID == "" {
		return nil, nil
	}
	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil {
		if err == store.ErrRoomNotFound {
			return nil, nil
		}
		return nil, err
	}
	if room.OwnerUserID == nil {
		return nil, nil
	}
	return s.LoadCredential(ctx, *room.OwnerUserID)
}

// CookieHeaderFor 取凭证的请求头 cookie，无凭证时为空串
func CookieHeaderFor(credential *store.NcmCredential) string {
	if credential == nil {
		return ""
	}
	return ToCookieHeader(credential.Cookies)
}

// CredentialKey 是凭证归属键，用作缓存 key
//
// 有凭证时用凭证的 userId，没有则退回请求者 userId（游客为 0）
func CredentialKey(credential *store.NcmCredential, userID int64) string {
	if credential != nil && credential.UserID > 0 {
		return formatInt(credential.UserID)
	}
	return formatInt(userID)
}

// formatInt 是 strconv.FormatInt 的短别名
func formatInt(value int64) string { return strconv.FormatInt(value, 10) }
