package main

// 内嵌网页端的登录态
//
// 壳窗口里的网页端不是浏览器登录用户：没有账号就一直以游客身份跑，游客被清理后
// token 失效，房间归属与站点通行证一起丢掉（表现为 AUTH_REQUIRED: Site access is
// required）。后端为此开了 POST /api/desktop/session：凭壳内管理令牌换一份本机
// 管理员票据。这里负责去取，并把票据拼成 iframe 地址上的查询串，页面启动时由
// desktopWindow 引导逻辑写进本地存储，此后与正常登录态完全一样。

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"zviewer/desktop/controller"
)

// embedSessionTTL 是票据缓存时长：access token 有效期 24h，取一半多留余量
const embedSessionTTL = 50 * time.Minute

// embedSessionTimeout 限制取票据的 HTTP 调用，后端没起来时不能让界面干等
const embedSessionTimeout = 4 * time.Second

type embedSessionCacheState struct {
	mu     sync.Mutex
	origin string
	query  string
	at     time.Time
}

var embedSessionCache embedSessionCacheState

// EmbedAuthQuery 返回要拼在内嵌地址后的查询串（desktopWindow/desktopToken/desktopRefresh）
//
// 后端未启动、找不到管理员账号等失败一律返回空串：内嵌页面照旧加载，只是不带登录态。
func (a *App) EmbedAuthQuery() (string, error) {
	ctrl := a.core.Ctrl()
	if ctrl == nil {
		return "", nil
	}
	origin := strings.TrimSuffix(strings.TrimSpace(ctrl.EmbedURL()), "/")
	if origin == "" {
		return "", nil
	}

	embedSessionCache.mu.Lock()
	defer embedSessionCache.mu.Unlock()
	if embedSessionCache.origin == origin && embedSessionCache.query != "" && time.Since(embedSessionCache.at) < embedSessionTTL {
		return embedSessionCache.query, nil
	}

	query := a.fetchEmbedAuthQuery(ctrl, origin, ctrl.DesktopToken())
	if query == "" {
		return "", nil
	}
	embedSessionCache.origin = origin
	embedSessionCache.query = query
	embedSessionCache.at = time.Now()
	return query, nil
}

func (a *App) fetchEmbedAuthQuery(ctrl *controller.Controller, origin, desktopToken string) string {
	ctx, cancel := context.WithTimeout(context.Background(), embedSessionTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+"/api/desktop/session", nil)
	if err != nil {
		return ""
	}
	request.Header.Set("X-Desktop-Token", desktopToken)
	// 走控制器的本地客户端：HTTPS 兜底地址下信任本地自签 CA。
	response, err := ctrl.LocalHTTPClient(embedSessionTimeout).Do(request)
	if err != nil {
		return ""
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return ""
	}
	var payload struct {
		AccessToken  string `json:"accessToken"`
		RefreshToken string `json:"refreshToken"`
	}
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		return ""
	}
	if payload.AccessToken == "" || payload.RefreshToken == "" {
		return ""
	}
	values := url.Values{}
	values.Set("desktopWindow", "1")
	values.Set("desktopToken", payload.AccessToken)
	values.Set("desktopRefresh", payload.RefreshToken)
	return values.Encode()
}
