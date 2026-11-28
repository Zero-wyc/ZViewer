package api

// HPP 插件源（hghub）路由，挂在 /api/stream/hghub。
//
// 与三个内置库的差异：那边的「配置」是一串地址，这边的单位是插件包，
// 所以管理入口不是 /api/crawler/libraries/{id}/config，而是插件增删改查。
// 搜索 / 详情 / 解析仍按库分派，门面在 crawler_libraries.go。
//
// 鉴权分两档：插件管理（导入、启停、删除、改设置）走 RequireDesktopOrAdmin——
// 装插件等于让第三方 JS 在本机发任意请求，不能让任意登录用户做；点播链路
// （搜片、详情、解析）走 Require，观众也要能跟着房主看。

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strings"

	"zviewer/backend/internal/hghub"
	"zviewer/backend/internal/httpx"
)

const (
	// hghubSearchLimitDefault 是搜片一次最多返回的条数。
	hghubSearchLimitDefault = 40
	// hghubImportManifestLimit 是插件列表一次最多导入的条目数（HPP 01 §4）。
	hghubImportManifestLimit = 500
)

func (s *Server) registerHghubRoutes(mux *http.ServeMux) {
	admin := s.Auth.RequireDesktopOrAdmin
	auth := s.Auth.Require

	mux.HandleFunc("GET /api/stream/hghub/sources", auth(s.handleHghubSources))
	mux.HandleFunc("GET /api/stream/hghub/plugins", admin(s.handleHghubPlugins))
	mux.HandleFunc("POST /api/stream/hghub/plugins/import", admin(s.handleHghubImport))
	mux.HandleFunc("PUT /api/stream/hghub/plugins/{id}", admin(s.handleHghubUpdatePlugin))
	mux.HandleFunc("DELETE /api/stream/hghub/plugins/{id}", admin(s.handleHghubDeletePlugin))

	mux.HandleFunc("GET /api/stream/hghub/search", auth(s.handleHghubSearch))
	mux.HandleFunc("GET /api/stream/hghub/detail", auth(s.handleHghubDetail))
	mux.HandleFunc("GET /api/stream/hghub/episodes", auth(s.handleHghubEpisodes))
	mux.HandleFunc("POST /api/stream/hghub/resolve", auth(s.handleHghubResolve))
	mux.HandleFunc("POST /api/stream/hghub/resolve-page", auth(s.handleHghubResolvePage))
}

// handleHghubSources 只列「能搜片的数据源插件」，给点片面板的下拉用。
//
// 为什么不复用 /plugins：那个端点是管理员视图（含停用插件、设置项、来源地址），
// 而搜片是普通房主在做。观众与普通房主的点片链路只需要 id + name。
func (s *Server) handleHghubSources(w http.ResponseWriter, r *http.Request) {
	sources, err := s.HGHub.Sources()
	if err != nil {
		log.Printf("[hghub] list sources error: %v", err)
		httpx.Fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	out := make([]map[string]any, 0, len(sources))
	for _, source := range sources {
		// 解析器不提供内容列表，不进下拉。
		if source.Kind == hghub.KindResolver {
			continue
		}
		out = append(out, map[string]any{"id": source.ID, "name": source.Name})
	}
	httpx.OK(w, map[string]any{"success": true, "sources": out})
}

// hghubPluginView 是插件列表的一行。
type hghubPluginView struct {
	ID             string               `json:"id"`
	Name           string               `json:"name"`
	Version        string               `json:"version"`
	Kind           string               `json:"kind"`
	Description    string               `json:"description,omitempty"`
	Author         string               `json:"author,omitempty"`
	Homepage       string               `json:"homepage,omitempty"`
	Enabled        bool                 `json:"enabled"`
	SourceURL      string               `json:"sourceUrl,omitempty"`
	Matches        []string             `json:"matches,omitempty"`
	Settings       []hghub.SettingField `json:"settings,omitempty"`
	SettingsValues map[string]any       `json:"settingsValues,omitempty"`
	UpdatedAt      string               `json:"updatedAt,omitempty"`
}

// handleHghubPlugins 列出已安装插件（含停用的）。
func (s *Server) handleHghubPlugins(w http.ResponseWriter, r *http.Request) {
	plugins, err := s.HGHub.List()
	if err != nil {
		httpx.InternalError(w, "GET /api/stream/hghub/plugins", err)
		return
	}
	views := make([]hghubPluginView, 0, len(plugins))
	for _, plugin := range plugins {
		values, _ := s.HGHub.Settings(plugin.Meta.ID)
		views = append(views, hghubPluginView{
			ID:             plugin.Meta.ID,
			Name:           plugin.Meta.Name,
			Version:        plugin.Meta.Version,
			Kind:           plugin.Meta.DisplayKind(),
			Description:    plugin.Meta.Description,
			Author:         plugin.Meta.Author,
			Homepage:       plugin.Meta.Homepage,
			Enabled:        plugin.Enabled,
			SourceURL:      plugin.Source,
			Matches:        plugin.Meta.Matches,
			Settings:       plugin.Meta.Settings,
			SettingsValues: values,
			UpdatedAt:      plugin.Record.UpdatedAt,
		})
	}
	httpx.OK(w, map[string]any{
		"success":   true,
		"available": s.HGHub.Available(),
		"root":      s.HGHub.Root(),
		"plugins":   views,
	})
}

// hghubImportBody 是导入请求体：贴源码或给地址，二选一。
type hghubImportBody struct {
	Code   string `json:"code"`
	URL    string `json:"url"`
	DryRun bool   `json:"dryRun"`
}

// hghubImportItem 是导入结果里的一条。
type hghubImportItem struct {
	ID       string   `json:"id,omitempty"`
	Name     string   `json:"name,omitempty"`
	Version  string   `json:"version,omitempty"`
	Kind     string   `json:"kind,omitempty"`
	Warnings []string `json:"warnings,omitempty"`
	Error    string   `json:"error,omitempty"`
}

// handleHghubImport 导入单个插件或一个插件列表。
//
// 「URL 里到底是插件还是列表」不靠扩展名判断（协议明确要求按内容识别）：
// 先试着当 manifest 解析，成功就按条目逐个导入，否则当单个 JS 插件。
func (s *Server) handleHghubImport(w http.ResponseWriter, r *http.Request) {
	var body hghubImportBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体不是有效 JSON")
		return
	}
	source := body.Code
	sourceURL := strings.TrimSpace(body.URL)
	if strings.TrimSpace(source) == "" {
		if sourceURL == "" {
			httpx.BadRequest(w, "请提供插件源码或插件地址")
			return
		}
		downloaded, err := hghub.FetchSource(r.Context(), sourceURL)
		if err != nil {
			hghubFail(w, err)
			return
		}
		source = downloaded
	}

	// 干跑：只回元信息，不落盘。界面用它先让用户确认装的是什么。
	if body.DryRun {
		meta, err := hghub.Preview(source)
		if err != nil {
			httpx.FailWithCode(w, http.StatusBadRequest, err.Error(), hghub.CodeInvalidArgument)
			return
		}
		httpx.OK(w, map[string]any{"success": true, "dryRun": true, "plugin": hghubImportItem{
			ID: meta.ID, Name: meta.Name, Version: meta.Version, Kind: meta.DisplayKind(),
		}})
		return
	}

	items := []hghubImportItem{}
	if manifest, ok := hghub.ParseManifest(source); ok {
		if len(manifest.Plugins) > hghubImportManifestLimit {
			httpx.BadRequest(w, "插件列表条目过多（上限 500）")
			return
		}
		for _, entry := range manifest.Plugins {
			items = append(items, s.importHghubEntry(r.Context(), sourceURL, entry))
		}
		httpx.OK(w, map[string]any{"success": true, "manifest": manifest.Name, "imported": items})
		return
	}

	item := s.importHghubEntry(r.Context(), sourceURL, hghub.ManifestEntry{URL: "", ID: ""}, source)
	items = append(items, item)
	if item.Error != "" {
		httpx.FailWithCode(w, http.StatusBadRequest, item.Error, hghub.CodeInvalidArgument)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "imported": items})
}

// importHghubEntry 导入一个条目；inline 非空时直接用这份源码（单个插件场景）。
func (s *Server) importHghubEntry(ctx context.Context, baseURL string, entry hghub.ManifestEntry, inline ...string) hghubImportItem {
	item := hghubImportItem{ID: entry.ID, Name: entry.Name, Version: entry.Version}

	source := ""
	if len(inline) > 0 {
		source = inline[0]
	} else {
		target := resolveImportURL(baseURL, entry.URL)
		if target == "" {
			item.Error = "插件列表里的地址不合法"
			return item
		}
		downloaded, err := hghub.FetchSource(ctx, target)
		if err != nil {
			item.ID, item.Name = entry.ID, entry.Name
			item.Error = err.Error()
			return item
		}
		source = downloaded
	}

	result, err := s.HGHub.Import(ctx, source, baseURL)
	if err != nil {
		item.Error = err.Error()
		return item
	}
	item.ID = result.Plugin.Meta.ID
	item.Name = result.Plugin.Meta.Name
	item.Version = result.Plugin.Meta.Version
	item.Kind = result.Plugin.Meta.DisplayKind()
	item.Warnings = result.Warnings
	return item
}

// resolveImportURL 解析列表里的相对地址（基准是列表自身地址）。
func resolveImportURL(base, ref string) string {
	trimmed := strings.TrimSpace(ref)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "http://") || strings.HasPrefix(trimmed, "https://") {
		return trimmed
	}
	if base == "" {
		return ""
	}
	parsed, err := url.Parse(base)
	if err != nil {
		return ""
	}
	relative, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	return parsed.ResolveReference(relative).String()
}

// hghubUpdateBody 是插件更新请求体：启停 + 设置值。
type hghubUpdateBody struct {
	Enabled  *bool          `json:"enabled"`
	Settings map[string]any `json:"settings"`
}

// handleHghubUpdatePlugin 启停插件 / 保存设置。
func (s *Server) handleHghubUpdatePlugin(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		httpx.BadRequest(w, "缺少插件 id")
		return
	}
	var body hghubUpdateBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体不是有效 JSON")
		return
	}
	if body.Enabled != nil {
		if err := s.HGHub.SetEnabled(id, *body.Enabled); err != nil {
			hghubFail(w, err)
			return
		}
	}
	if body.Settings != nil {
		if err := s.HGHub.SetSettings(id, body.Settings); err != nil {
			hghubFail(w, err)
			return
		}
	}
	httpx.OK(w, map[string]any{"success": true, "id": id})
}

// handleHghubDeletePlugin 卸载插件（连同它的存储与设置）。
func (s *Server) handleHghubDeletePlugin(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		httpx.BadRequest(w, "缺少插件 id")
		return
	}
	if err := s.HGHub.Remove(id); err != nil {
		hghubFail(w, err)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "id": id})
}

// handleHghubSearch 搜片。
func (s *Server) handleHghubSearch(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	pluginID := strings.TrimSpace(query.Get("plugin"))
	keyword := strings.TrimSpace(query.Get("keyword"))
	if pluginID == "" {
		httpx.BadRequest(w, "缺少 plugin 参数")
		return
	}
	if keyword == "" {
		httpx.BadRequest(w, "缺少 keyword 参数")
		return
	}
	results, err := s.HGHub.Search(r.Context(), pluginID, keyword, hghubSearchLimitDefault)
	if err != nil {
		hghubFail(w, err)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "results": results})
}

// handleHghubDetail 取详情（含分集列表）。
func (s *Server) handleHghubDetail(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	pluginID := strings.TrimSpace(query.Get("plugin"))
	mediaID := strings.TrimSpace(query.Get("id"))
	if pluginID == "" || mediaID == "" {
		httpx.BadRequest(w, "缺少 plugin 或 id 参数")
		return
	}
	detail, err := s.HGHub.Detail(r.Context(), pluginID, mediaID)
	if err != nil {
		hghubFail(w, err)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "detail": detail})
}

// handleHghubEpisodes 分集翻页（playlists[].next 非空时才会被调用）。
func (s *Server) handleHghubEpisodes(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	pluginID := strings.TrimSpace(query.Get("plugin"))
	mediaID := strings.TrimSpace(query.Get("mediaId"))
	playlistID := strings.TrimSpace(query.Get("playlistId"))
	if pluginID == "" || mediaID == "" || playlistID == "" {
		httpx.BadRequest(w, "缺少 plugin / mediaId / playlistId 参数")
		return
	}
	episodes, next, err := s.HGHub.Episodes(r.Context(), pluginID, mediaID, playlistID, strings.TrimSpace(query.Get("cursor")))
	if err != nil {
		hghubFail(w, err)
		return
	}
	httpx.OK(w, map[string]any{"success": true, "episodes": episodes, "next": next})
}

// hghubResolveBody 是点播解析请求体。
type hghubResolveBody struct {
	Plugin     string `json:"plugin"`
	MediaID    string `json:"mediaId"`
	EpisodeID  string `json:"episodeId"`
	PlaylistID string `json:"playlistId"`
	ServerID   string `json:"serverId"`
	Reason     string `json:"reason"`
}

// handleHghubResolve 解析播放地址。
//
// 插件返回 page 流时**在这里就地交给解析器插件**：前端只认「可播地址」一种结果，
// 让它自己再发一次请求只会把协议细节漏到界面层。协议也是这么规定的（宿主负责）。
func (s *Server) handleHghubResolve(w http.ResponseWriter, r *http.Request) {
	var body hghubResolveBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体不是有效 JSON")
		return
	}
	playback, err := s.HGHub.Resolve(r.Context(), hghub.ResolveRequest{
		PluginID:   strings.TrimSpace(body.Plugin),
		MediaID:    strings.TrimSpace(body.MediaID),
		EpisodeID:  strings.TrimSpace(body.EpisodeID),
		PlaylistID: strings.TrimSpace(body.PlaylistID),
		ServerID:   strings.TrimSpace(body.ServerID),
		Reason:     body.Reason,
	})
	if err != nil {
		hghubFail(w, err)
		return
	}
	s.writeHghubPlayback(w, r, playback)
}

// hghubResolvePageBody 是解析器调用请求体。
type hghubResolvePageBody struct {
	ResolverID string            `json:"resolverId"`
	URL        string            `json:"url"`
	Headers    map[string]string `json:"headers"`
	ServerID   string            `json:"serverId"`
	Reason     string            `json:"reason"`
}

// handleHghubResolvePage 直接调解析器插件（换解析器 / 手动指定时用）。
func (s *Server) handleHghubResolvePage(w http.ResponseWriter, r *http.Request) {
	var body hghubResolvePageBody
	if err := httpx.DecodeJSON(r, &body); err != nil {
		httpx.BadRequest(w, "请求体不是有效 JSON")
		return
	}
	playback, err := s.HGHub.ResolvePage(r.Context(), hghub.ResolvePageRequest{
		ResolverID: strings.TrimSpace(body.ResolverID),
		URL:        strings.TrimSpace(body.URL),
		Headers:    body.Headers,
		ServerID:   strings.TrimSpace(body.ServerID),
		Reason:     body.Reason,
	})
	if err != nil {
		hghubFail(w, err)
		return
	}
	s.writeHghubPlayback(w, r, playback)
}

// writeHghubPlayback 输出播放信息；page 流就地交给解析器。
func (s *Server) writeHghubPlayback(w http.ResponseWriter, r *http.Request, playback *hghub.PlaybackInfo) {
	resolvedBy := ""
	if first := playback.Streams[0]; first.Kind == hghub.StreamKindPage {
		// 凭据头不得转交解析器（HPP 06 §3）。
		headers := map[string]string{}
		for key, value := range first.Headers {
			switch strings.ToLower(key) {
			case "authorization", "cookie":
				continue
			}
			headers[key] = value
		}
		resolved, err := s.HGHub.ResolvePage(r.Context(), hghub.ResolvePageRequest{
			ResolverID: first.ResolverID,
			URL:        first.URL,
			Headers:    headers,
		})
		if err != nil {
			hghubFail(w, err)
			return
		}
		resolvedBy = first.ResolverID
		playback = resolved
	}
	payload := map[string]any{
		"success":     true,
		"streams":     playback.Streams,
		"servers":     playback.Servers,
		"subtitles":   playback.Subtitles,
		"expiresAt":   playback.ExpiresAt,
		"durationSec": playback.DurationSec,
		"resumeSec":   playback.ResumeSec,
	}
	if resolvedBy != "" {
		payload["resolvedBy"] = resolvedBy
	}
	httpx.OK(w, payload)
}

// hghubFail 把插件错误映射成 HTTP 状态 + code。
func hghubFail(w http.ResponseWriter, err error) {
	status := http.StatusBadGateway
	code := ""
	var pluginErr *hghub.Error
	if errors.As(err, &pluginErr) {
		code = pluginErr.Code
		switch pluginErr.Code {
		case hghub.CodeInvalidArgument, hghub.CodeUnsupported:
			status = http.StatusBadRequest
		case hghub.CodeNotFound:
			status = http.StatusNotFound
		case hghub.CodeContentLocked:
			status = http.StatusForbidden
		case hghub.CodeAuthRequired, hghub.CodeAuthExpired:
			status = http.StatusUnauthorized
		case hghub.CodeTimeout, hghub.CodeCancelled:
			status = http.StatusGatewayTimeout
		case hghub.CodeInternal:
			status = http.StatusInternalServerError
		}
	}
	httpx.FailWithCode(w, status, err.Error(), code)
}
