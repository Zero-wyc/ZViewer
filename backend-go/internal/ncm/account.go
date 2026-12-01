package ncm

import (
	"context"
	"log"
	"strconv"
	"strings"
	"time"

	"zviewer/backend/internal/store"
)

// LoginStatus 是 /api/music/login/status 的响应，字段与前端约定一致
type LoginStatus struct {
	LoggedIn  bool    `json:"loggedIn"`
	Nickname  *string `json:"nickname"`
	AvatarURL *string `json:"avatarUrl"`
	VIPType   *int64  `json:"vipType"`
	VIPStatus *int64  `json:"vipStatus"`
}

// GetLoginStatus 查询用户的网易云登录状态，游客（userId<=0）返回未登录
// 资料补全失败只保留登录状态本身，不整体报错
func (s *Service) GetLoginStatus(ctx context.Context, userID int64) (*LoginStatus, error) {
	credential, err := s.LoadCredential(ctx, userID)
	if err != nil {
		return nil, err
	}
	if credential != nil {
		s.refreshProfileIfNeeded(ctx, credential)
	}
	status := &LoginStatus{LoggedIn: credential != nil}
	if credential != nil {
		status.Nickname = credential.Nickname
		status.AvatarURL = credential.AvatarURL
		status.VIPType = credential.VIPType
		status.VIPStatus = credential.VIPStatus
	}
	return status, nil
}

// refreshProfileIfNeeded 用凭证 cookie 补全账号资料与会员信息并回写
// 仅当 vipType 为空或 0 时触发，失败只告警不落库
func (s *Service) refreshProfileIfNeeded(ctx context.Context, credential *store.NcmCredential) {
	if credential.VIPType != nil && *credential.VIPType != 0 {
		return
	}
	cookieHeader := CookieHeaderFor(credential)
	if cookieHeader == "" {
		return
	}

	// /user/account 补昵称、头像、vipType
	profileResp, err := s.Call(ctx, "/user/account", cookieHeader)
	if err != nil {
		log.Printf("[ncm] login/status 账号资料补全失败: %v", err)
		return
	}
	profile := ExtractProfile(profileResp.Body)
	mergeProfileIntoCredential(credential, profile)

	// profile 判定不出会员时用 /vip/info 补
	if credential.VIPType == nil || *credential.VIPType == 0 {
		vipResp, err := s.Call(ctx, "/vip/info?uid="+strconv.FormatInt(credential.UserID, 10), cookieHeader)
		if err != nil {
			log.Printf("[ncm] login/status 会员信息补全失败: %v", err)
			return
		}
		applyVIPInfo(credential, vipResp.Body, profile)
	}

	if err := s.Creds.Save(ctx, credential.UserID, credential.Cookies, store.NcmProfilePatch{
		Nickname:  credential.Nickname,
		AvatarURL: credential.AvatarURL,
		VIPType:   credential.VIPType,
		VIPStatus: credential.VIPStatus,
	}); err != nil {
		log.Printf("[ncm] login/status 账号资料回写失败: %v", err)
	}
}

// applyVIPInfo 用 /vip/info 的三档会员对象判定 VIP
//
// profile.vipType 对部分黑胶会员不反映实际状态，改看 associator（黑胶）、
// musicPackage（音乐包）、redplus（黑胶 PLUS），任一在有效期内就算会员；
// SVIP 只能从图标 URL 认，接口没有独立字段
func applyVIPInfo(credential *store.NcmCredential, body any, profile *Profile) {
	root, ok := body.(map[string]any)
	if !ok {
		return
	}
	data, ok := root["data"].(map[string]any)
	if !ok {
		return
	}

	now := time.Now().UnixMilli()
	legacyLevel := int64Or(data["redVipLevel"], 0)
	legacyIcon, _ := data["redVipDynamicIconUrl"].(string)
	active := legacyLevel > 0 || legacyIcon != ""
	svip := isSVIPIcon(legacyIcon)

	for _, slotKey := range []string{"associator", "musicPackage", "redplus"} {
		slot, ok := data[slotKey].(map[string]any)
		if !ok {
			continue
		}
		vipCode := int64Or(slot["vipCode"], 0)
		expireTime := int64Or(slot["expireTime"], 0)
		slotIcon, _ := slot["iconUrl"].(string)
		if expireTime > now || (expireTime == 0 && vipCode > 0) {
			active = true
			if isSVIPIcon(slotIcon) {
				svip = true
			}
		}
	}

	status := int64(0)
	if active {
		status = 1
	}
	credential.VIPStatus = &status
	switch {
	case active && svip:
		vipType := int64(11)
		credential.VIPType = &vipType
	case active:
		vipType := int64(10)
		credential.VIPType = &vipType
	case profile != nil && profile.VIPType != nil:
		credential.VIPType = profile.VIPType
	}
}

// isSVIPIcon 判断会员图标 URL 是否指向 SVIP
func isSVIPIcon(iconURL string) bool {
	return strings.Contains(strings.ToLower(iconURL), "svip")
}

// mergeProfileIntoCredential 用 profile 的非 nil 字段覆盖凭证
func mergeProfileIntoCredential(credential *store.NcmCredential, profile *Profile) {
	if credential == nil || profile == nil {
		return
	}
	if profile.Nickname != nil {
		credential.Nickname = profile.Nickname
	}
	if profile.AvatarURL != nil {
		credential.AvatarURL = profile.AvatarURL
	}
	if profile.VIPType != nil {
		credential.VIPType = profile.VIPType
	}
	if profile.VIPStatus != nil {
		credential.VIPStatus = profile.VIPStatus
	}
}

// AlbumWithFullSongs 取专辑详情并补齐被截断的歌曲列表
//
// 带 MUSIC_U 的登录态会给截断的 songs，匿名请求反而给全量，album.size 是总数；
// songs 少于 size 时再匿名请求一次，匿名更全就整单采用
//
// albumID 用 float64：只要求有限且大于 0，1.5 也会原样拼进上游 URL，
// 输出按 JS 数字字面量，1 不写成 1.0
//
// 响应不是 JSON 对象时返回 (nil, nil)，由路由层回 502
func (s *Service) AlbumWithFullSongs(ctx context.Context, albumID float64, cookieHeader string) (any, error) {
	path := "/album?id=" + strconv.FormatFloat(albumID, 'f', -1, 64)
	primary, err := s.Call(ctx, path, cookieHeader)
	if err != nil {
		return nil, err
	}
	body, ok := primary.Body.(map[string]any)
	if !ok {
		return nil, nil
	}

	size := int64(0)
	if album, ok := body["album"].(map[string]any); ok {
		size = int64Or(album["size"], 0)
	}
	songs, _ := body["songs"].([]any)
	if size <= int64(len(songs)) {
		return body, nil
	}

	anonymous, err := s.Call(ctx, path, "")
	if err != nil {
		log.Printf("[ncm] 专辑匿名补齐失败: %v", err)
		return body, nil
	}
	anonBody, ok := anonymous.Body.(map[string]any)
	if !ok {
		return body, nil
	}
	anonSongs, _ := anonBody["songs"].([]any)
	if len(anonSongs) > len(songs) {
		return anonBody, nil
	}
	return body, nil
}

// int64Or 把 JSON 数值转 int64，类型不符时用默认值
func int64Or(value any, fallback int64) int64 {
	number, ok := toFloat(value)
	if !ok {
		return fallback
	}
	return int64(number)
}
