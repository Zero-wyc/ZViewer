package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/room"
	"zviewer/backend/internal/sio"
)

type socketAuthSession struct {
	mu           sync.Mutex
	refreshToken string
	principal    *auth.Claims
	renewed      bool
	timer        *time.Timer
}

// registerSocketRoutes 把 Socket.IO 挂到 /socket.io/ 上
//
// 该 handler 与其余路由一样经过 cors / requestLogger；WebSocket 升级走 Hijack，
// 日志里只有那次 HTTP 101 请求，属正常
func (s *Server) registerSocketRoutes(mux *http.ServeMux) {
	if s.Socket == nil {
		return
	}
	s.Socket.UseAuth(s.socketAuth)
	s.Socket.UsePacketAuth(s.socketPacketAuth)
	s.Socket.OnConnect(func(sc *sio.Socket) {
		principal := room.SocketPrincipal(sc)
		if principal.IsCLI() {
			// CLI 代理不需要令牌续期，只能注册/查询代理信息，不能进房或接收房间事件
			if s.RoomSvc != nil {
				s.RoomSvc.AttachCliAgent(sc)
			}
			return
		}
		s.armTokenExpiry(sc)
		if s.RoomSvc != nil {
			s.RoomSvc.AttachSocket(sc)
		}
	})
	mux.Handle("/socket.io/", s.Socket)
}

// socketAuth 认证 socket 连接
//
// 令牌来源顺序固定：cookie → handshake.auth.token → query.token
// 只认 auth.token 会让同源带 cookie 的浏览器全部掉到 connect_error，前端表现为刷新后一直未连接
func (s *Server) socketAuth(h *sio.Handshake) error {
	// zcontrol-cli 代理走独立通道，不带用户令牌
	if raw, ok := h.Auth["agent"]; ok {
		var agent string
		if json.Unmarshal(raw, &agent) == nil && agent == "zcontrol-cli" {
			h.Data[room.PrincipalDataKey] = room.CLIPrincipal()
			return nil
		}
	}

	candidates := accessTokenCandidatesFromHandshake(h)
	if len(candidates) == 0 {
		return errors.New("未提供认证令牌")
	}
	// 逐个校验：失效的 access_token cookie 不能挡住刚签发的 auth.token，
	// 否则「拿游客令牌 → 握手 401 → 再拿令牌」会死循环
	var claims *auth.Claims
	token := ""
	for _, candidate := range candidates {
		verified, err := s.Tokens.VerifyAccess(candidate)
		if err != nil {
			continue
		}
		if s.Auth != nil {
			if err := s.Auth.AssertActive(context.Background(), verified); err != nil {
				continue
			}
		}
		claims, token = verified, candidate
		break
	}
	if claims == nil {
		return errors.New("认证令牌无效或已过期")
	}

	// 后续所有 handler 都从强类型主体读身份，包括房间归属与角色判定
	h.Data[room.PrincipalDataKey] = room.UserPrincipal(claims.UserID, claims.Role, claims.Username, claims.GuestID)
	h.Data["issuedAtMs"] = claims.IssuedAtMs
	if claims.ExpiresAt != nil {
		h.Data["exp"] = claims.ExpiresAt.Unix()
	}
	// 原始令牌留在连接上供逐包复核
	h.Data["__token"] = token
	h.Data["__authSession"] = &socketAuthSession{
		refreshToken: s.pickRefreshToken(h),
		principal:    claims,
	}
	return nil
}

// socketPacketAuth 逐包校验身份
//
// 令牌可能在连接存活期间被撤销（改密码、封禁、角色变更），只校验握手等于给旧连接永久通行证
func (s *Server) socketPacketAuth(sc *sio.Socket) error {
	if room.SocketPrincipal(sc).IsCLI() {
		return nil
	}
	var err error
	if value, _ := sc.GetData("__authSession"); value != nil {
		session := value.(*socketAuthSession)
		session.mu.Lock()
		err = s.checkSocketSession(sc, session)
		session.mu.Unlock()
	} else {
		err = s.checkSocketSession(sc, nil)
	}
	if errors.Is(err, auth.ErrTokenExpired) {
		sc.Emit("auth-expired", map[string]any{"code": "TOKEN_EXPIRED"})
	}
	return err
}

// Renew in the server so a throttled background page keeps its socket and room
// The original refresh credential remains the revocation and expiry boundary
func (s *Server) checkSocketSession(sc *sio.Socket, session *socketAuthSession) error {
	value, _ := sc.GetData("__token")
	token, _ := value.(string)
	if token == "" {
		return errors.New("认证令牌已撤销或已过期")
	}
	claims, err := s.Tokens.VerifyAccess(token)
	if errors.Is(err, auth.ErrTokenExpired) && session != nil && session.refreshToken != "" {
		refresh, refreshErr := s.verifySocketRefresh(session)
		if refreshErr != nil {
			return refreshErr
		}
		if refresh.IsGuest() {
			token, err = s.Tokens.GenerateGuestAccess(refresh.GuestID)
		} else {
			token, err = s.Tokens.GenerateAccess(refresh.UserID, refresh.Role, refresh.Username)
		}
		if err != nil {
			return err
		}
		claims, err = s.Tokens.VerifyAccess(token)
		if err != nil {
			return err
		}
		exp := claims.ExpiresAt.Unix()
		if refresh.ExpiresAt.Unix() < exp {
			exp = refresh.ExpiresAt.Unix()
		}
		sc.SetData("__token", token)
		sc.SetData("exp", exp)
		session.renewed = true
	} else if err != nil {
		return err
	}
	if session != nil && session.renewed {
		if _, err := s.verifySocketRefresh(session); err != nil {
			return err
		}
	}
	if s.Auth != nil {
		return s.Auth.AssertActive(context.Background(), claims)
	}
	return nil
}

func (s *Server) verifySocketRefresh(session *socketAuthSession) (*auth.Claims, error) {
	refresh, err := s.Tokens.VerifyRefresh(session.refreshToken)
	if err != nil {
		return nil, err
	}
	original := session.principal
	if refresh.ExpiresAt == nil || refresh.UserID != original.UserID ||
		refresh.Role != original.Role || refresh.GuestID != original.GuestID {
		return nil, auth.ErrTokenInactive
	}
	if s.Auth != nil {
		if err := s.Auth.AssertActive(context.Background(), refresh); err != nil {
			return nil, err
		}
	}
	return refresh, nil
}

// armTokenExpiry renews a live session without relying on browser timers
// Access-only clients retain the expiry notice and disconnect recovery protocol
func (s *Server) armTokenExpiry(sc *sio.Socket) {
	value, _ := sc.GetData("__authSession")
	session, _ := value.(*socketAuthSession)
	if session == nil {
		session = &socketAuthSession{}
	}
	var schedule func()
	schedule = func() {
		value, _ := sc.GetData("exp")
		exp, ok := value.(int64)
		if !ok || exp <= 0 {
			return
		}
		delay := time.Until(time.Unix(exp, 0))
		if delay < 0 {
			delay = 0
		}
		session.timer = time.AfterFunc(delay, func() {
			session.mu.Lock()
			if s.Socket == nil || !s.Socket.Connected(sc.ID) {
				session.mu.Unlock()
				return
			}
			err := s.checkSocketSession(sc, session)
			// A renewed access token must not outlive its original refresh session
			if err == nil {
				if deadline, _ := sc.GetData("exp"); deadline.(int64) <= time.Now().Unix() {
					err = auth.ErrTokenExpired
				}
			}
			if err == nil {
				schedule()
			}
			session.mu.Unlock()
			if err != nil {
				if errors.Is(err, auth.ErrTokenExpired) {
					sc.Emit("auth-expired", map[string]any{"code": "TOKEN_EXPIRED"})
				}
				sc.Disconnect("token expired or revoked")
			}
		})
	}
	sc.OnDisconnect(func(string) {
		session.mu.Lock()
		defer session.mu.Unlock()
		if session.timer != nil {
			session.timer.Stop()
		}
	})
	session.mu.Lock()
	schedule()
	session.mu.Unlock()
}

// refreshTokenCandidatesFromHandshake 按 cookie → auth 载荷的顺序收集刷新令牌
func refreshTokenCandidatesFromHandshake(h *sio.Handshake) []string {
	candidates := make([]string, 0, 2)
	if cookie, err := (&http.Request{Header: h.Headers}).Cookie(auth.RefreshCookieName); err == nil && cookie.Value != "" {
		candidates = append(candidates, cookie.Value)
	}
	var token string
	if json.Unmarshal(h.Auth["refreshToken"], &token) == nil && token != "" {
		duplicated := false
		for _, candidate := range candidates {
			if candidate == token {
				duplicated = true
				break
			}
		}
		if !duplicated {
			candidates = append(candidates, token)
		}
	}
	return candidates
}

// pickRefreshToken 返回第一个能通过验签的刷新令牌
//
// 失效的 cookie 不能挡住刚拿到的那一个：HTTP 场景后端不写 cookie，残留值多来自上一次 HTTPS 会话
func (s *Server) pickRefreshToken(h *sio.Handshake) string {
	candidates := refreshTokenCandidatesFromHandshake(h)
	for _, candidate := range candidates {
		if _, err := s.Tokens.VerifyRefresh(candidate); err == nil {
			return candidate
		}
	}
	if len(candidates) > 0 {
		return candidates[0]
	}
	return ""
}

// accessTokenCandidatesFromHandshake 按 cookie → auth.token → query.token 收集访问令牌
//
// 返回列表而不是单值：失效的 access_token cookie 不能压过刚签发的 auth.token
func accessTokenCandidatesFromHandshake(h *sio.Handshake) []string {
	candidates := make([]string, 0, 3)
	seen := make(map[string]struct{}, 3)
	add := func(value string) {
		value = strings.TrimSpace(value)
		if value == "" {
			return
		}
		if _, ok := seen[value]; ok {
			return
		}
		seen[value] = struct{}{}
		candidates = append(candidates, value)
	}

	if cookie, err := (&http.Request{Header: h.Headers}).Cookie(auth.AccessCookieName); err == nil {
		add(cookie.Value)
	}
	if raw, ok := h.Auth["token"]; ok {
		var token string
		if json.Unmarshal(raw, &token) == nil {
			add(token)
		}
	}
	add(h.Query.Get("token"))
	return candidates
}

// movieList 是注入给房间层的影片列表读取器
//
// DTO 由 api 层构造，房间层只负责广播与判断 currentMovieId 是否还在列表里
func (s *Server) movieList(ctx context.Context, roomID string) (*room.MovieList, error) {
	movies, err := s.Movies.ListByRoom(ctx, roomID)
	if err != nil {
		return nil, err
	}
	dtos := make([]any, 0, len(movies))
	ids := make([]int64, 0, len(movies))
	for _, m := range movies {
		dtos = append(dtos, s.authorizedMovieDTO(m))
		ids = append(ids, m.ID)
	}
	return &room.MovieList{DTOs: dtos, IDs: ids}, nil
}
