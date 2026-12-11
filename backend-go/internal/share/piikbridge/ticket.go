package piikbridge

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// SiteCookie 是 /signal 的站点通行证，Path 限定在信令路径上
	SiteCookie = "zv_piik_site"
	// TTL 覆盖「拿凭证到建连」这段，重连前重新取一次凭证
	siteTicketTTL = 10 * time.Minute
)

// GrantSiteAccess 为当前浏览器签发通行证
//
// ZViewer 的 site access 等价物是「登录且通过房间校验」，凭证下发时已验过；
// 这里把结论变成一枚短期 cookie，供 WebSocket 升级时复述，WS 带不了 Authorization 头
func (b *Bridge) GrantSiteAccess(w http.ResponseWriter, r *http.Request, subject string) {
	value := b.SiteTicket(subject)
	http.SetCookie(w, &http.Cookie{
		Name:     SiteCookie,
		Value:    value,
		Path:     SignalPath,
		MaxAge:   int(siteTicketTTL / time.Second),
		HttpOnly: true,
		Secure:   requestScheme(r) == "https",
		SameSite: http.SameSiteLaxMode,
	})
}

// SiteTicket 与 cookie 同签名同 TTL，供拿不到 cookie 的上下文复述
//
// 桌面壳把网页端放在 wails.localhost 的 iframe 里，页面相对它属于第三方上下文，
// SameSite=Lax 的通行证 cookie 既不会被写进也不会被带出，只能改为把票据交给
// 前端，让信令 URL 用 site 参数带回来
func (b *Bridge) SiteTicket(subject string) string {
	return b.signTicket(subject, time.Now().Add(siteTicketTTL))
}

// siteAccess 是 Piik 的 SiteAccessAtUpgrade 回调
func (b *Bridge) siteAccess(r *http.Request) bool {
	now := time.Now()
	if cookie, err := r.Cookie(SiteCookie); err == nil && cookie.Value != "" {
		if b.verifyTicket(cookie.Value, now) {
			return true
		}
	}
	// site 查询参数是 cookie 的等价物，只用于 cookie 送不到的第三方上下文
	if token := r.URL.Query().Get("site"); token != "" {
		return b.verifyTicket(token, now)
	}
	// 都没有的升级请求按未登录处理：房主被拒，观众仍可凭 grant 过门
	return false
}

func (b *Bridge) signTicket(subject string, expires time.Time) string {
	payload := strconv.FormatInt(expires.UnixMilli(), 10) + ":" + subject
	encoded := base64.RawURLEncoding.EncodeToString([]byte(payload))
	return encoded + "." + base64.RawURLEncoding.EncodeToString(b.mac(encoded))
}

func (b *Bridge) verifyTicket(value string, now time.Time) bool {
	encoded, signature, ok := strings.Cut(value, ".")
	if !ok || encoded == "" || signature == "" {
		return false
	}
	given, err := base64.RawURLEncoding.DecodeString(signature)
	if err != nil || !hmac.Equal(given, b.mac(encoded)) {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return false
	}
	expiresText, _, ok := strings.Cut(string(raw), ":")
	if !ok {
		return false
	}
	expiresMs, err := strconv.ParseInt(expiresText, 10, 64)
	if err != nil {
		return false
	}
	return now.UnixMilli() < expiresMs
}

func (b *Bridge) mac(encoded string) []byte {
	mac := hmac.New(sha256.New, b.secret)
	mac.Write([]byte(encoded))
	return mac.Sum(nil)
}
