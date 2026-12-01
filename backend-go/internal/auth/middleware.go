package auth

import (
	"context"
	"crypto/subtle"
	"net/http"
	"os"
	"strings"

	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/store"
)

type claimsKey struct{}

// Authenticator 把令牌校验接到 HTTP 中间件上
type Authenticator struct {
	Manager *Manager
	Users   *store.Users
}

// NewAuthenticator 构造中间件集合
func NewAuthenticator(manager *Manager, users *store.Users) *Authenticator {
	return &Authenticator{Manager: manager, Users: users}
}

// authenticate 逐个候选令牌校验，返回第一个通过的身份
//
// 不能只校验优先级最高的那个：HTTP 请求上可能同时存在失效的 access_token cookie
// 和刚签发的有效 Bearer，只认前者会让客户端永远 401
func (a *Authenticator) authenticate(r *http.Request) *Claims {
	for _, token := range AccessTokenCandidates(r) {
		claims, err := a.Manager.VerifyAccess(token)
		if err != nil {
			continue
		}
		if err := a.assertActive(r.Context(), claims); err != nil {
			continue
		}
		return claims
	}
	return nil
}

// Require 强制鉴权，失败直接返回 401
func (a *Authenticator) Require(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		candidates := AccessTokenCandidates(r)
		if len(candidates) == 0 {
			httpx.Unauthorized(w, "未提供认证令牌")
			return
		}
		claims := a.authenticate(r)
		if claims == nil {
			httpx.Unauthorized(w, "认证令牌无效、已撤销或已过期")
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), claimsKey{}, claims)))
	}
}

// Optional 可选鉴权：无 token 或 token 全部失效都按匿名放行
func (a *Authenticator) Optional(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if claims := a.authenticate(r); claims != nil {
			r = r.WithContext(context.WithValue(r.Context(), claimsKey{}, claims))
		}
		next(w, r)
	}
}

// RequireRoot 仅允许超级管理员
func (a *Authenticator) RequireRoot(next http.HandlerFunc) http.HandlerFunc {
	return a.Require(func(w http.ResponseWriter, r *http.Request) {
		if claims := ClaimsFrom(r.Context()); claims == nil || claims.Role != RoleRoot {
			httpx.Forbidden(w, "无权限：仅超级管理员可操作")
			return
		}
		next(w, r)
	})
}

// RequireAdmin 允许超级管理员与管理员
//
// 403 文案与 RequireRoot 的不同，两条分属不同模块，需逐字保持
func (a *Authenticator) RequireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return a.Require(func(w http.ResponseWriter, r *http.Request) {
		claims := ClaimsFrom(r.Context())
		if claims == nil || (claims.Role != RoleRoot && claims.Role != RoleAdmin) {
			httpx.Forbidden(w, "无权限：仅管理员可操作")
			return
		}
		next(w, r)
	})
}

// RequireRootExact 与 RequireRoot 判定相同，但 403 文案是「仅 root 可操作」
//
// serverFiles 走 RequireRoot，admin 与 updater 用这套文案，两套文案需分别保持
func (a *Authenticator) RequireRootExact(next http.HandlerFunc) http.HandlerFunc {
	return a.Require(func(w http.ResponseWriter, r *http.Request) {
		if claims := ClaimsFrom(r.Context()); claims == nil || claims.Role != RoleRoot {
			httpx.Forbidden(w, "无权限：仅 root 可操作")
			return
		}
		next(w, r)
	})
}

// AssertActive 是 assertActive 的对外入口，供实时层逐包校验复用
//
// HTTP 中间件与 socket 逐包鉴权必须同一套判定，否则会出现
// HTTP 已 401 而 socket 仍能发包的半失效状态
func (a *Authenticator) AssertActive(ctx context.Context, claims *Claims) error {
	return a.assertActive(ctx, claims)
}

// assertActive 校验令牌当前仍然有效
// 游客只校验 guestId 存在，正式用户还要核对状态、角色与吊销时间戳
func (a *Authenticator) assertActive(ctx context.Context, claims *Claims) error {
	if claims.IsGuest() {
		if claims.GuestID == "" {
			return ErrTokenInactive
		}
		return nil
	}
	user, err := a.Users.FindByID(ctx, claims.UserID)
	if err != nil {
		return ErrTokenInactive
	}
	if user.Status != StatusActive || user.Role != claims.Role {
		return ErrTokenInactive
	}
	// 改密后签发的 tokenInvalidBefore 会淘汰此前所有 token（含被盗的 refresh）
	if user.TokenInvalidBefore != nil && !claims.IssuedAtTime().After(*user.TokenInvalidBefore) {
		return ErrTokenInactive
	}
	return nil
}

// ClaimsFrom 取出当前请求的身份，未登录返回 nil
func ClaimsFrom(ctx context.Context) *Claims {
	claims, _ := ctx.Value(claimsKey{}).(*Claims)
	return claims
}

// 桌面壳管理通道
//
// GUI 启动台不是网页登录用户，没有 JWT，但需要调用爬虫引擎的管理接口
// 壳在后端启动时注入随机生成的 ZVIEWER_DESKTOP_TOKEN，请求带 X-Desktop-Token 即可
//
// 只对显式标注的接口生效（当前仅 /api/crawler/* 管理段），不改变其它路由的鉴权
const desktopTokenHeader = "X-Desktop-Token"

// desktopClaims 是壳内请求的伪身份，等同 root 但没有 userId
func desktopClaims() *Claims {
	return &Claims{
		UserID:   0,
		Role:     RoleRoot,
		Username: "desktop",
	}
}

// RequireDesktopOrAdmin 允许桌面壳令牌或管理员 JWT 访问
//
// 需 ZVIEWER_DESKTOP_TOKEN 非空、请求头与其逐字相等（constant-time）、且 ZVIEWER_DESKTOP=1
// 三者缺一不生效，未托管部署即使猜到 header 名也不行
func (a *Authenticator) RequireDesktopOrAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if token := desktopTokenFromEnv(); token != "" {
			provided := strings.TrimSpace(r.Header.Get(desktopTokenHeader))
			if provided != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(token)) == 1 {
				next(w, r.WithContext(context.WithValue(r.Context(), claimsKey{}, desktopClaims())))
				return
			}
		}
		a.RequireAdmin(next)(w, r)
	}
}

func desktopTokenFromEnv() string {
	if os.Getenv("ZVIEWER_DESKTOP") != "1" {
		return ""
	}
	return strings.TrimSpace(os.Getenv("ZVIEWER_DESKTOP_TOKEN"))
}
