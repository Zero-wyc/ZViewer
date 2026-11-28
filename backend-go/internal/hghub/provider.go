package hghub

// 能力调用层：把 ZViewer 的三个入口（搜片 / 详情选集 / 播放解析）翻译成 HPP 的
// media + search + resolver 调用，并把返回值转成前端能直接用的形状。
//
// 这里只做「形状归一 + 少量兜底」，不做业务判断：季集匹配、换源、进度都不在
// 这一层，保持与 kazumi/cms 的执行器同构。

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// Source 是来源库门面要的一条插件信息。
type Source struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

// Sources 列出启用的**数据源**插件（解析器不是内容来源，不进这个清单）。
//
// 门面的「N 个源」与点片下拉都读它：解析器混进来会让用户以为多了一个能搜片的站。
func (s *Service) Sources() ([]Source, error) {
	plugins, err := s.List()
	if err != nil {
		return nil, err
	}
	out := make([]Source, 0, len(plugins))
	for _, plugin := range plugins {
		if !plugin.Enabled || plugin.Meta.IsResolver() {
			continue
		}
		out = append(out, Source{ID: plugin.Meta.ID, Name: plugin.Meta.Name, Kind: plugin.Meta.DisplayKind()})
	}
	return out, nil
}

// requirePlugin 取一个启用插件，缺失时给出可读错误。
func (s *Service) requirePlugin(id string) (*Plugin, error) {
	plugin, err := s.Get(id)
	if err != nil {
		return nil, newError(CodeInternal, err.Error())
	}
	if plugin == nil {
		return nil, newError(CodeNotFound, "插件未安装或已停用："+id)
	}
	return plugin, nil
}

// Search 调一个插件的 search.search。
func (s *Service) Search(ctx context.Context, pluginID, keyword string, limit int) ([]SearchResult, error) {
	plugin, err := s.requirePlugin(pluginID)
	if err != nil {
		return nil, err
	}
	params := map[string]any{"query": strings.TrimSpace(keyword)}
	if limit > 0 {
		params["limit"] = limit
	}
	payload, err := newPluginHost(plugin, s.store, s.appVersion).call(ctx, callTarget{"search", "search"}, params)
	if err != nil {
		return nil, err
	}

	var page struct {
		Items []rawMediaItem `json:"items"`
	}
	if err := json.Unmarshal(payload, &page); err != nil {
		return nil, newError(CodeUpstreamChanged, "搜索返回值结构不对")
	}
	out := make([]SearchResult, 0, len(page.Items))
	for _, item := range page.Items {
		out = append(out, SearchResult{
			ID:          strings.TrimSpace(item.ID),
			Title:       item.Title,
			Cover:       item.Cover.URL,
			Description: item.Description,
			Type:        item.Type,
			Year:        item.Year,
			Plugin:      plugin.Meta.ID,
			PluginName:  plugin.Meta.Name,
		})
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// Detail 调 media.getDetail。
func (s *Service) Detail(ctx context.Context, pluginID, mediaID string) (*MediaDetail, error) {
	plugin, err := s.requirePlugin(pluginID)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(mediaID) == "" {
		return nil, newError(CodeInvalidArgument, "缺少 mediaId")
	}
	payload, err := newPluginHost(plugin, s.store, s.appVersion).call(ctx, callTarget{"media", "getDetail"}, map[string]any{"id": mediaID})
	if err != nil {
		return nil, err
	}

	var raw rawDetail
	if err := json.Unmarshal(payload, &raw); err != nil {
		return nil, newError(CodeUpstreamChanged, "详情返回值结构不对")
	}
	if strings.TrimSpace(raw.Title) == "" {
		return nil, newError(CodeUpstreamChanged, "详情缺少标题")
	}
	detail := &MediaDetail{
		ID:          firstNonEmpty(raw.ID, mediaID),
		Title:       raw.Title,
		Type:        raw.Type,
		Cover:       raw.Cover.URL,
		Backdrop:    raw.Backdrop.URL,
		Description: raw.Description,
		Year:        raw.Year,
		Plugin:      plugin.Meta.ID,
		PluginName:  plugin.Meta.Name,
		Playlists:   make([]Playlist, 0, len(raw.Playlists)),
	}
	for _, rawPlaylist := range raw.Playlists {
		playlist := Playlist{
			ID:       firstNonEmpty(rawPlaylist.ID, "main"),
			Label:    rawPlaylist.Label,
			Kind:     rawPlaylist.Kind,
			Episodes: make([]Episode, 0, len(rawPlaylist.Episodes)),
		}
		// next 显式给 null 表示没有更多；键缺失也当没有。
		if next := decodeCursor(rawPlaylist.Next); next != "" {
			playlist.Next = next
		}
		for index, rawEpisode := range rawPlaylist.Episodes {
			episode := Episode{
				ID:            strings.TrimSpace(rawEpisode.ID),
				Index:         rawEpisode.Index,
				Label:         rawEpisode.Label,
				Title:         rawEpisode.Title,
				Season:        rawEpisode.Season,
				EpisodeNumber: rawEpisode.EpisodeNumber,
				DurationSec:   rawEpisode.DurationSec,
				Locked:        rawEpisode.Locked,
				LockReason:    rawEpisode.LockReason,
			}
			if episode.Index <= 0 {
				episode.Index = index + 1
			}
			if episode.ID == "" {
				continue
			}
			playlist.Episodes = append(playlist.Episodes, episode)
		}
		detail.Playlists = append(detail.Playlists, playlist)
	}
	return detail, nil
}

// Episodes 调 media.listEpisodes（分集没一次给完时用）。
func (s *Service) Episodes(ctx context.Context, pluginID, mediaID, playlistID, cursor string) ([]Episode, string, error) {
	plugin, err := s.requirePlugin(pluginID)
	if err != nil {
		return nil, "", err
	}
	params := map[string]any{"mediaId": mediaID, "playlistId": playlistID}
	if strings.TrimSpace(cursor) != "" {
		params["cursor"] = cursor
	}
	payload, err := newPluginHost(plugin, s.store, s.appVersion).call(ctx, callTarget{"media", "listEpisodes"}, params)
	if err != nil {
		return nil, "", err
	}
	var page struct {
		Items []rawEpisode    `json:"items"`
		Next  json.RawMessage `json:"next"`
	}
	if err := json.Unmarshal(payload, &page); err != nil {
		return nil, "", newError(CodeUpstreamChanged, "分集返回值结构不对")
	}
	out := make([]Episode, 0, len(page.Items))
	for index, item := range page.Items {
		episode := Episode{
			ID:            strings.TrimSpace(item.ID),
			Index:         item.Index,
			Label:         item.Label,
			Title:         item.Title,
			Season:        item.Season,
			EpisodeNumber: item.EpisodeNumber,
			DurationSec:   item.DurationSec,
			Locked:        item.Locked,
			LockReason:    item.LockReason,
		}
		if episode.Index <= 0 {
			episode.Index = index + 1
		}
		if episode.ID == "" {
			continue
		}
		out = append(out, episode)
	}
	return out, decodeCursor(page.Next), nil
}

// ResolveRequest 是一次点播解析请求。
type ResolveRequest struct {
	PluginID   string
	MediaID    string
	EpisodeID  string
	PlaylistID string
	ServerID   string
	Reason     string
	MaxHeight  int
}

// Resolve 调 media.resolvePlayback。
func (s *Service) Resolve(ctx context.Context, request ResolveRequest) (*PlaybackInfo, error) {
	plugin, err := s.requirePlugin(request.PluginID)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(request.MediaID) == "" || strings.TrimSpace(request.EpisodeID) == "" {
		return nil, newError(CodeInvalidArgument, "缺少 mediaId 或 episodeId")
	}
	params := map[string]any{
		"mediaId":   request.MediaID,
		"episodeId": request.EpisodeID,
		"reason":    resolveReason(request.Reason),
		"codecs":    []string{"h264"},
	}
	if request.PlaylistID != "" {
		params["playlistId"] = request.PlaylistID
	}
	if request.ServerID != "" {
		params["serverId"] = request.ServerID
	}
	if request.MaxHeight > 0 {
		params["maxHeight"] = request.MaxHeight
	}
	payload, err := newPluginHost(plugin, s.store, s.appVersion).call(ctx, callTarget{"media", "resolvePlayback"}, params)
	if err != nil {
		return nil, err
	}
	return parsePlayback(payload)
}

// ResolvePageRequest 是解析器调用请求。
type ResolvePageRequest struct {
	ResolverID string
	URL        string
	Headers    map[string]string
	ServerID   string
	Reason     string
	MaxHeight  int
}

// ResolvePage 把播放页交给解析器插件（HPP 06 §3）。
//
// 没指定解析器时按 meta.matches 自动挑：命中多个用 id 序第一个，与协议里
// 「让用户选」的体验差距在多插件命中时才出现，一期先给确定性行为。
func (s *Service) ResolvePage(ctx context.Context, request ResolvePageRequest) (*PlaybackInfo, error) {
	pageURL := strings.TrimSpace(request.URL)
	if pageURL == "" {
		return nil, newError(CodeInvalidArgument, "缺少播放页地址")
	}

	var plugin *Plugin
	if strings.TrimSpace(request.ResolverID) != "" {
		found, err := s.requirePlugin(request.ResolverID)
		if err != nil {
			return nil, err
		}
		plugin = found
	} else {
		found, err := s.findResolver(pageURL)
		if err != nil {
			return nil, err
		}
		if found == nil {
			return nil, newError(CodeNotFound, "没有可用的解析器插件，请先安装能处理该站点的解析器")
		}
		plugin = found
	}
	if !plugin.Meta.IsResolver() {
		return nil, newError(CodeInvalidArgument, "该插件不是解析器")
	}

	params := map[string]any{
		"url":    pageURL,
		"reason": resolveReason(request.Reason),
		"codecs": []string{"h264"},
	}
	if len(request.Headers) > 0 {
		params["headers"] = request.Headers
	}
	if request.ServerID != "" {
		params["serverId"] = request.ServerID
	}
	if request.MaxHeight > 0 {
		params["maxHeight"] = request.MaxHeight
	}
	payload, err := newPluginHost(plugin, s.store, s.appVersion).call(ctx, callTarget{"resolver", "resolve"}, params)
	if err != nil {
		return nil, err
	}
	return parsePlayback(payload)
}

// findResolver 按主机名匹配解析器。
func (s *Service) findResolver(pageURL string) (*Plugin, error) {
	host := hostOf(pageURL)
	if host == "" {
		return nil, newError(CodeInvalidArgument, "播放页地址不合法")
	}
	plugins, err := s.List()
	if err != nil {
		return nil, err
	}
	for _, plugin := range plugins {
		if !plugin.Enabled || !plugin.Meta.IsResolver() {
			continue
		}
		for _, pattern := range plugin.Meta.Matches {
			if matchHostPattern(pattern, host) {
				return plugin, nil
			}
		}
	}
	return nil, nil
}

// parsePlayback 把插件返回的播放信息归一。
func parsePlayback(payload json.RawMessage) (*PlaybackInfo, error) {
	var raw rawPlayback
	if err := json.Unmarshal(payload, &raw); err != nil {
		return nil, newError(CodeUpstreamChanged, "播放信息结构不对")
	}
	if len(raw.Streams) == 0 {
		return nil, newError(CodeContentLocked, "该来源没有返回可播放地址")
	}
	info := &PlaybackInfo{
		Streams:     make([]Stream, 0, len(raw.Streams)),
		Servers:     raw.Servers,
		Subtitles:   raw.Subtitles,
		ExpiresAt:   raw.ExpiresAt,
		DurationSec: raw.DurationSec,
		ResumeSec:   raw.ResumeSec,
	}
	for _, item := range raw.Streams {
		url := strings.TrimSpace(item.URL)
		if url == "" {
			continue
		}
		kind := strings.TrimSpace(item.Kind)
		if kind == "" {
			kind = StreamKindMedia
		}
		stream := Stream{
			URL:        url,
			Kind:       kind,
			Format:     strings.TrimSpace(item.Format),
			Codec:      item.Codec,
			Label:      item.Label,
			Height:     item.Height,
			Bitrate:    item.Bitrate,
			ServerID:   item.ServerID,
			Live:       item.Live,
			Headers:    item.Headers,
			ResolverID: item.ResolverID,
			External:   item.External,
		}
		if kind == StreamKindMedia && stream.Format == "" {
			stream.Format = inferFormat(url)
		}
		info.Streams = append(info.Streams, stream)
	}
	if len(info.Streams) == 0 {
		return nil, newError(CodeContentLocked, "该来源没有返回可播放地址")
	}
	return info, nil
}

// inferFormat 从地址推断容器格式（协议要求 media 流声明 format）。
func inferFormat(rawURL string) string {
	lower := strings.ToLower(rawURL)
	if index := strings.IndexAny(lower, "?#"); index >= 0 {
		lower = lower[:index]
	}
	switch {
	case strings.HasSuffix(lower, ".m3u8"):
		return "hls"
	case strings.HasSuffix(lower, ".mpd"):
		return "dash"
	default:
		return "progressive"
	}
}

// resolveReason 归一解析原因（协议只认 play / preload / refresh）。
func resolveReason(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "preload", "refresh":
		return strings.ToLower(strings.TrimSpace(value))
	default:
		return "play"
	}
}

// matchHostPattern 实现 HPP 的主机模式：精确、*.domain、*。
func matchHostPattern(pattern, host string) bool {
	pattern = strings.ToLower(strings.TrimSpace(pattern))
	host = strings.ToLower(strings.TrimSpace(host))
	if pattern == "" || host == "" {
		return false
	}
	if pattern == "*" {
		return true
	}
	if strings.HasPrefix(pattern, "*.") {
		suffix := strings.TrimPrefix(pattern, "*.")
		return strings.HasSuffix(host, "."+suffix)
	}
	return pattern == host
}

// hostOf 取 URL 的主机名。
func hostOf(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	index := strings.Index(trimmed, "://")
	if index < 0 {
		return ""
	}
	rest := trimmed[index+3:]
	if cut := strings.IndexAny(rest, "/?#"); cut >= 0 {
		rest = rest[:cut]
	}
	if at := strings.LastIndex(rest, "@"); at >= 0 {
		rest = rest[at+1:]
	}
	if colon := strings.LastIndex(rest, ":"); colon >= 0 && !strings.Contains(rest[colon:], "]") {
		rest = rest[:colon]
	}
	return strings.Trim(rest, "[]")
}

// decodeCursor 解析分页游标：null / 缺失 / 空串都表示「没有下一页」。
func decodeCursor(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var text string
	if err := json.Unmarshal(raw, &text); err != nil {
		return ""
	}
	return strings.TrimSpace(text)
}

// firstNonEmpty 返回第一个非空字符串。
func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

// imageRef 兼容协议的两种图片写法：纯地址，或 { url, headers }。
type imageRef struct {
	URL string
}

func (i *imageRef) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, "\"") {
		var text string
		if err := json.Unmarshal(data, &text); err != nil {
			return err
		}
		i.URL = text
		return nil
	}
	var object struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(data, &object); err != nil {
		return err
	}
	i.URL = object.URL
	return nil
}

// rawMediaItem / rawDetail / rawPlaylist / rawEpisode / rawPlayback 是协议原始形状。
type rawMediaItem struct {
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Type        string   `json:"type"`
	Cover       imageRef `json:"cover"`
	Backdrop    imageRef `json:"backdrop"`
	Description string   `json:"description"`
	Year        int      `json:"year"`
}

type rawDetail struct {
	rawMediaItem
	Playlists []rawPlaylist `json:"playlists"`
}

type rawPlaylist struct {
	ID       string          `json:"id"`
	Label    string          `json:"label"`
	Kind     string          `json:"kind"`
	Episodes []rawEpisode    `json:"episodes"`
	Next     json.RawMessage `json:"next"`
}

type rawEpisode struct {
	ID            string   `json:"id"`
	Index         int      `json:"index"`
	Label         string   `json:"label"`
	Title         string   `json:"title"`
	Season        *int     `json:"season"`
	EpisodeNumber *float64 `json:"episodeNumber"`
	DurationSec   int      `json:"durationSec"`
	Locked        bool     `json:"locked"`
	LockReason    string   `json:"lockReason"`
}

type rawPlayback struct {
	Streams     []rawStream     `json:"streams"`
	Servers     []Server        `json:"servers"`
	Subtitles   []SubtitleTrack `json:"subtitles"`
	ExpiresAt   int64           `json:"expiresAt"`
	DurationSec int             `json:"durationSec"`
	ResumeSec   int             `json:"resumeSec"`
}

type rawStream struct {
	URL        string            `json:"url"`
	Kind       string            `json:"kind"`
	Format     string            `json:"format"`
	Codec      string            `json:"codec"`
	Label      string            `json:"label"`
	Height     int               `json:"height"`
	Bitrate    int64             `json:"bitrate"`
	ServerID   string            `json:"serverId"`
	Live       bool              `json:"live"`
	Headers    map[string]string `json:"headers"`
	ResolverID string            `json:"resolverId"`
	External   *ExternalTarget   `json:"external"`
}

// String 便于日志输出。
func (s *Service) String() string {
	return fmt.Sprintf("hghub(root=%s)", s.store.Root())
}
