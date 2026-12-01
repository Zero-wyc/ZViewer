// Package ncm 是「一起听」音乐模块的网易云（NCM）实现
//
// 在本进程内完成 weapi / eapi / linuxapi 加密、40 多条接口的参数映射、
// 扫码登录与云盘上传，一次 /api/music/ncm/* 请求就是一次函数调用
//
// 同包按文件分层：
//
//	upstream.go  真实网易云 HTTP 调用（加密、UA、cookie 组装）
//	routes.go    对外路径 → 上游路径的参数映射表
//	dispatch.go  分发，二维码与歌单两段式取数有本地实现
//	cloud.go     云盘上传五步链
//	forward.go   前端入口：剥离客户端登录态、注入凭证、cookie 落库
//	account.go   登录状态、专辑补齐
//	stream.go    音质降级链、直链缓存、音频流代理
package ncm

import (
	"encoding/json"
	"strconv"
	"strings"
)

// cookieName 取 Set-Cookie 原始串里的 cookie 名，即首个 = 之前的部分
func cookieName(setCookie string) string {
	index := strings.Index(setCookie, "=")
	if index > 0 {
		return strings.TrimSpace(setCookie[:index])
	}
	return strings.TrimSpace(setCookie)
}

// ToCookieHeader 把持久化的 cookie JSON 数组转成请求头格式
//
// 只取 name=value 部分，以 "; " 连接，非法数组或非字符串元素按空处理
func ToCookieHeader(cookiesRaw string) string {
	var arr []any
	if err := json.Unmarshal([]byte(cookiesRaw), &arr); err != nil {
		return ""
	}
	parts := make([]string, 0, len(arr))
	for _, item := range arr {
		text, ok := item.(string)
		if !ok || text == "" {
			continue
		}
		pair := strings.TrimSpace(strings.SplitN(text, ";", 2)[0])
		if pair != "" {
			parts = append(parts, pair)
		}
	}
	return strings.Join(parts, "; ")
}

// ParseStoredCookies 解析持久化的 cookie JSON 数组，失败或非数组返回空
func ParseStoredCookies(cookiesRaw string) []string {
	var arr []any
	if err := json.Unmarshal([]byte(cookiesRaw), &arr); err != nil {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		if text, ok := item.(string); ok {
			out = append(out, text)
		}
	}
	return out
}

// MergeCookies 把新 Set-Cookie 合并进既有数组，按 cookie 名去重，新值覆盖旧值
//
// 返回顺序是首次出现的顺序
func MergeCookies(existing, incoming []string) []string {
	order := make([]string, 0, len(existing)+len(incoming))
	values := make(map[string]string, len(existing)+len(incoming))
	for _, item := range append(append([]string{}, existing...), incoming...) {
		if item == "" {
			continue
		}
		name := cookieName(item)
		if _, seen := values[name]; !seen {
			order = append(order, name)
		}
		values[name] = item
	}
	out := make([]string, 0, len(order))
	for _, name := range order {
		out = append(out, values[name])
	}
	return out
}

// Profile 是从 NCM 响应里抽出来的账号资料
//
// 每个字段用指针区分「字段缺失」与「值为 0」，vipType 为 0 时会再请求 /vip/info
type Profile struct {
	Nickname    *string
	AvatarURL   *string
	VIPType     *int64
	VIPStatus   *int64
	RedVIPLevel *int64
}

// ExtractProfile 从 NCM 响应体提取账号资料
//
// 兼容 body.profile 与 body.data.profile 两种结构，昵称与头像都为空时返回 nil
func ExtractProfile(body any) *Profile {
	root, ok := body.(map[string]any)
	if !ok || root == nil {
		return nil
	}
	raw, isObject := root["profile"].(map[string]any)
	if !isObject {
		if data, ok := root["data"].(map[string]any); ok {
			raw, isObject = data["profile"].(map[string]any)
		}
	}
	if !isObject || raw == nil {
		return nil
	}

	profile := &Profile{
		Nickname:    stringField(raw, "nickname"),
		AvatarURL:   stringField(raw, "avatarUrl"),
		VIPType:     intField(raw, "vipType"),
		VIPStatus:   intField(raw, "vipStatus"),
		RedVIPLevel: intField(raw, "redVipLevel"),
	}
	nicknameEmpty := profile.Nickname == nil || *profile.Nickname == ""
	avatarEmpty := profile.AvatarURL == nil || *profile.AvatarURL == ""
	if nicknameEmpty && avatarEmpty {
		return nil
	}
	return profile
}

// HasLoginCookies 判断 Set-Cookie 列表是否包含 MUSIC_U 或 __csrf
func HasLoginCookies(setCookies []string) bool {
	for _, item := range setCookies {
		name := strings.ToLower(cookieName(item))
		if name == "music_u" || strings.Contains(name, "csrf") {
			return true
		}
	}
	return false
}

// stringField 取字符串字段，类型不符时返回 nil
func stringField(source map[string]any, key string) *string {
	if value, ok := source[key].(string); ok {
		return &value
	}
	return nil
}

// intField 取数字字段，类型不符时返回 nil
func intField(source map[string]any, key string) *int64 {
	value, ok := toFloat(source[key])
	if !ok {
		return nil
	}
	result := int64(value)
	return &result
}

// toFloat 把 JSON 解出来的各种数值形态统一成 float64
func toFloat(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	case json.Number:
		parsed, err := v.Float64()
		return parsed, err == nil
	case string:
		parsed, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil {
			return 0, false
		}
		return parsed, true
	}
	return 0, false
}
