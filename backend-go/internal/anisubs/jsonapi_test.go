package anisubs

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"zviewer/backend/internal/webfetch"
)

// requestRecord 是假 transport 记下的请求副本
type requestRecord struct {
	body   string
	query  string
	header http.Header
}

func jsonResponse(req *http.Request, payload string) *http.Response {
	return &http.Response{
		StatusCode: http.StatusOK,
		Body:       io.NopCloser(strings.NewReader(payload)),
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Request:    req,
	}
}

func decodeSearchConfig(t *testing.T, raw string) *SearchConfig {
	t.Helper()
	var config SearchConfig
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		t.Fatalf("配置解析失败: %v", err)
	}
	return &config
}

func TestJSONAPIProviderSearchEpisodesPlay(t *testing.T) {
	var mu sync.Mutex
	records := map[string]requestRecord{}
	restore := webfetch.SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		body, _ := io.ReadAll(req.Body)
		key := req.URL.Host + req.URL.Path
		mu.Lock()
		records[key] = requestRecord{body: string(body), query: req.URL.RawQuery, header: req.Header.Clone()}
		mu.Unlock()
		switch key {
		case "api.xifan.example/rest/v1/rpc/search_animes":
			return jsonResponse(req, `[{"id":785,"title":"孤独摇滚！"}]`), nil
		case "api.xifan.example/rest/v1/rpc/get_anime_detail":
			return jsonResponse(req, `{"sources":[`+
				`{"name":"稀饭旧番主线-1","episodes":[{"id":11455,"kind":"main","title":"翻转孤独","episode_number":1}]},`+
				`{"name":"备用线路","episodes":[{"id":11456,"kind":"sp","title":"特别篇","episode_number":1}]}`+
				`]}`), nil
		case "api.xifan.example/functions/v1/issue-web-playback":
			return jsonResponse(req, `{"ok":true,"candidates":[`+
				`{"source_name":"备用线路","url":"https://cdn.example/b.mp4"},`+
				`{"source_name":"稀饭旧番主线-1","url":"https://cdn.example/a.mp4"}`+
				`]}`), nil
		}
		return jsonResponse(req, `{}`), nil
	}))
	t.Cleanup(restore)

	config := decodeSearchConfig(t, `{
		"baseUrl": "https://api.xifan.example",
		"headers": "apikey: secret-key\nAuthorization: Bearer secret-key\nOrigin: https://next.xifan.example",
		"requestInterval": 1,
		"search": {
			"request": {
				"url": "https://api.xifan.example/rest/v1/rpc/search_animes",
				"method": "POST",
				"body": "{\"search_term\":\"{keyword}\",\"page_number\":{page},\"items_per_page\":{pageSize}}"
			},
			"pageSize": 50,
			"selectItems": "$[*]",
			"selectName": "$.title",
			"selectId": "$.id",
			"subjectUrlTemplate": "https://next.xifan.example/anime/{id}"
		},
		"subject": {
			"request": {
				"url": "https://api.xifan.example/rest/v1/rpc/get_anime_detail",
				"method": "POST",
				"body": "{\"p_id\":{id}}"
			},
			"channelFormatId": "grouped",
			"channelFormatGrouped": {"selectChannels": "$.sources[*]", "selectChannelName": "$.name"},
			"episodes": {
				"selectEpisodes": "$.episodes[*]",
				"selectName": "$.title",
				"selectId": "$.id",
				"selectSort": "$.episode_number",
				"selectType": "$.kind",
				"typeMapping": "main=MainStory\nsp=SP\nova=OVA\noad=OAD\nmovie=MainStory\nex=SP",
				"nameTemplate": "{sort} {name}",
				"episodeUrlTemplate": "https://next.xifan.example/anime/{subjectId}/play/{id}"
			}
		},
		"play": {
			"request": {
				"url": "https://api.xifan.example/functions/v1/issue-web-playback",
				"method": "POST",
				"body": "{\"action\":\"fallback\",\"episode_id\":{id}}"
			},
			"selectCandidates": "$.candidates[*]",
			"selectCandidateChannel": "$.source_name",
			"selectVideoUrl": "$.url",
			"fallbackToFirstCandidate": false,
			"referer": ""
		}
	}`)
	provider := NewJSONAPIProvider("ani_subs_json-api_xifan-dongman-next", "稀饭动漫 Next", config)
	if provider == nil {
		t.Fatal("json-api provider 不应为 nil")
	}

	results, err := provider.Search(context.Background(), "孤独摇滚")
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(results) != 1 || results[0].ID != "https://next.xifan.example/anime/785" ||
		results[0].Title != "孤独摇滚！" || results[0].Source != "ani_subs_json-api_xifan-dongman-next" {
		t.Fatalf("搜索结果 = %+v", results)
	}
	searchRecord := records["api.xifan.example/rest/v1/rpc/search_animes"]
	if searchRecord.header.Get("apikey") != "secret-key" ||
		searchRecord.header.Get("Authorization") != "Bearer secret-key" ||
		searchRecord.header.Get("Origin") != "https://next.xifan.example" {
		t.Errorf("搜索请求头 = %v", searchRecord.header)
	}
	var searchBody map[string]any
	if err := json.Unmarshal([]byte(searchRecord.body), &searchBody); err != nil {
		t.Fatalf("搜索 body 不是合法 JSON: %v (%s)", err, searchRecord.body)
	}
	if searchBody["search_term"] != "孤独摇滚" || searchBody["items_per_page"] != float64(50) {
		t.Errorf("搜索 body = %v", searchBody)
	}

	episodes, err := provider.Episodes(context.Background(), results[0].ID)
	if err != nil {
		t.Fatalf("分集失败: %v", err)
	}
	if len(episodes) != 2 {
		t.Fatalf("分集 = %+v", episodes)
	}
	if episodes[0].Title != "1 翻转孤独" || episodes[0].EpisodeNumber != 1 ||
		episodes[0].ID != "https://next.xifan.example/anime/785/play/11455" {
		t.Errorf("第 1 集 = %+v", episodes[0])
	}
	if episodes[1].Title != "SP1 特别篇" || episodes[1].EpisodeNumber != 1 {
		t.Errorf("SP 集 = %+v", episodes[1])
	}
	if got := records["api.xifan.example/rest/v1/rpc/get_anime_detail"].body; got != `{"p_id":785}` {
		t.Errorf("详情 body = %s", got)
	}

	firstPlayback, err := provider.PlaybackURL(context.Background(), episodes[0])
	if err != nil || firstPlayback == nil {
		t.Fatalf("播放解析失败: %+v / %v", firstPlayback, err)
	}
	if firstPlayback.URL != "https://cdn.example/a.mp4" || firstPlayback.Format != "mp4" {
		t.Errorf("播放结果 = %+v", firstPlayback)
	}
	if got := records["api.xifan.example/functions/v1/issue-web-playback"].body; got != `{"action":"fallback","episode_id":11455}` {
		t.Errorf("播放 body = %s", got)
	}

	secondPlayback, err := provider.PlaybackURL(context.Background(), episodes[1])
	if err != nil || secondPlayback == nil || secondPlayback.URL != "https://cdn.example/b.mp4" {
		t.Fatalf("SP 按线路匹配失败: %+v / %v", secondPlayback, err)
	}
}

func TestJSONAPIVideoSelectionFallback(t *testing.T) {
	document := map[string]any{"candidates": []any{
		map[string]any{"source_name": "线路A", "url": "https://cdn.example/a.mp4"},
		map[string]any{"source_name": "线路B", "url": "https://cdn.example/b.mp4"},
	}}
	disabled := false
	play := &JSONAPIPlayStage{
		SelectCandidates:         "$.candidates[*]",
		SelectCandidateChannel:   "$.source_name",
		SelectVideoURL:           "$.url",
		FallbackToFirstCandidate: &disabled,
	}
	if got := selectJSONAPIVideoURL(document, play, "线路B"); got != "https://cdn.example/b.mp4" {
		t.Errorf("按线路匹配 = %q", got)
	}
	if got := selectJSONAPIVideoURL(document, play, "未知线路"); got != "" {
		t.Errorf("关闭回退时未知线路应为空，得到 %q", got)
	}
	if got := selectJSONAPIVideoURL(document, play, ""); got != "https://cdn.example/a.mp4" {
		t.Errorf("无线路信息应取第一条，得到 %q", got)
	}
	play.FallbackToFirstCandidate = nil
	if got := selectJSONAPIVideoURL(document, play, "未知线路"); got != "https://cdn.example/a.mp4" {
		t.Errorf("缺省回退应取第一条，得到 %q", got)
	}
}

func TestJSONAPIGetRequestsAndHeaders(t *testing.T) {
	var mu sync.Mutex
	records := map[string]requestRecord{}
	restore := webfetch.SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		key := req.URL.Host + req.URL.Path
		mu.Lock()
		records[key] = requestRecord{query: req.URL.RawQuery, header: req.Header.Clone()}
		mu.Unlock()
		switch key {
		case "www.aniwatch.example/api/animes":
			return jsonResponse(req, `{"code":0,"data":{"list":[{"id":161,"title":"剧场总集篇"}]}}`), nil
		case "www.aniwatch.example/api/animes/161/episodes":
			return jsonResponse(req, `{"code":0,"data":[{"id":2088,"number":1,"title":"前篇"}]}`), nil
		case "www.aniwatch.example/api/episodes/2088":
			return jsonResponse(req, `{"code":0,"data":{"video_url":"https://cdn.example/v.mp4"}}`), nil
		}
		return jsonResponse(req, `{}`), nil
	}))
	t.Cleanup(restore)

	config := decodeSearchConfig(t, `{
		"baseUrl": "https://www.aniwatch.example",
		"headers": "Cookie: b=b1\nReferer: https://www.aniwatch.example/",
		"userAgent": "AniWatchUA/1",
		"requestInterval": 1,
		"search": {
			"request": {"url": "https://www.aniwatch.example/api/animes?q={keyword}&page={page}&limit={pageSize}", "method": "GET"},
			"pageSize": 20,
			"selectItems": "$.data.list[*]",
			"selectName": "$.title",
			"selectId": "$.id",
			"subjectUrlTemplate": "https://www.aniwatch.example/anime/{id}"
		},
		"subject": {
			"request": {"url": "https://www.aniwatch.example/api/animes/{id}/episodes", "method": "GET"},
			"channelFormatId": "no-channel",
			"episodes": {
				"selectEpisodes": "$.data[*]",
				"selectName": "$.title",
				"selectId": "$.id",
				"selectSort": "$.number",
				"selectType": "",
				"nameTemplate": "{sort} {name}",
				"episodeUrlTemplate": "https://www.aniwatch.example/play/{id}"
			}
		},
		"play": {
			"request": {"url": "https://www.aniwatch.example/api/episodes/{id}", "method": "GET"},
			"selectVideoUrl": "$.data.video_url",
			"referer": "https://www.aniwatch.example/"
		}
	}`)
	provider := NewJSONAPIProvider("ani_subs_json-api_aniwatch", "AniWatch", config)
	results, err := provider.Search(context.Background(), "孤独 摇滚")
	if err != nil || len(results) != 1 || results[0].ID != "https://www.aniwatch.example/anime/161" {
		t.Fatalf("搜索失败: %+v / %v", results, err)
	}
	searchRecord := records["www.aniwatch.example/api/animes"]
	if searchRecord.header.Get("Cookie") != "b=b1" ||
		searchRecord.header.Get("Referer") != "https://www.aniwatch.example/" ||
		searchRecord.header.Get("User-Agent") != "AniWatchUA/1" {
		t.Errorf("请求头 = %v", searchRecord.header)
	}
	if !strings.Contains(searchRecord.query, "q=%E5%AD%A4%E7%8B%AC%20%E6%91%87%E6%BB%9A") {
		t.Errorf("关键词应按 URL 片段编码，query = %s", searchRecord.query)
	}
	episodes, err := provider.Episodes(context.Background(), results[0].ID)
	if err != nil || len(episodes) != 1 || episodes[0].Title != "1 前篇" {
		t.Fatalf("分集失败: %+v / %v", episodes, err)
	}
	playback, err := provider.PlaybackURL(context.Background(), episodes[0])
	if err != nil || playback == nil || playback.URL != "https://cdn.example/v.mp4" {
		t.Fatalf("播放解析失败: %+v / %v", playback, err)
	}
	if playback.Headers["Referer"] != "https://www.aniwatch.example/" {
		t.Errorf("播放请求头 = %v", playback.Headers)
	}
}

func TestWebSelectorUsesSourceUserAgent(t *testing.T) {
	var gotUA string
	restore := webfetch.SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		gotUA = req.Header.Get("User-Agent")
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(strings.NewReader(`<a href="/v/1">番剧</a>`)),
			Header:     http.Header{"Content-Type": []string{"text/html"}},
			Request:    req,
		}, nil
	}))
	t.Cleanup(restore)

	config := &SearchConfig{
		SearchURL:       "https://site.example/search?wd={keyword}",
		SubjectFormatID: "a",
		SelectorSubjectFormatA: &SubjectFormatA{
			SelectLists: "a",
		},
		UserAgent: "Anime7UA/1",
	}
	provider := NewWebSelectorProvider("ani_subs_web-selector_anime7", "Anime7", config)
	results, err := provider.Search(context.Background(), "动漫")
	if err != nil || len(results) != 1 {
		t.Fatalf("搜索失败: %+v / %v", results, err)
	}
	if gotUA != "Anime7UA/1" {
		t.Errorf("搜索请求 UA = %q，期望沿用配置值", gotUA)
	}
}

func TestStableSourceIDsKeepLegacyAlias(t *testing.T) {
	const body = `{"schemaVersion":2,"mediaSources":[` +
		`{"id":"2k-dongman","factoryId":"web-selector","version":2,"arguments":{"name":"2k动漫","searchConfig":{"searchUrl":"https://example.com/s?q={keyword}"}}},` +
		`{"factoryId":"web-selector","version":2,"arguments":{"name":"无ID源","searchConfig":{"searchUrl":"https://example.com/s?q={keyword}"}}}]}`
	subscription, err := decodeSubscription(body)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	providers := buildProvidersFromSubscription(subscription, nil, "https://example.com/css1.json", false)
	if len(providers) != 2 {
		t.Fatalf("provider 数量 = %d", len(providers))
	}
	if providers[0].ID != "ani_subs_web-selector_2k-dongman" || providers[0].LegacyID != "ani_subs_web-selector_0" {
		t.Errorf("有稳定 id 的源 = %+v", providers[0])
	}
	if providers[1].ID != "ani_subs_web-selector_1" || providers[1].LegacyID != "ani_subs_web-selector_1" {
		t.Errorf("无 id 的源应沿用下标 = %+v", providers[1])
	}

	service := &Service{
		settings:  newTestSettings(t, `{}`),
		hash:      `{}`,
		providers: providers,
		loaded:    true,
	}
	if provider := service.Get(context.Background(), "ani_subs_web-selector_2k-dongman"); provider == nil || provider.Name() != "2k动漫" {
		t.Errorf("稳定 id 取源失败: %v", provider)
	}
	// 已加入房间的老影片仍存旧下标 id，必须还能找回原源
	if provider := service.Get(context.Background(), "ani_subs_web-selector_0"); provider == nil || provider.Name() != "2k动漫" {
		t.Errorf("老 id 兼容失败: %v", provider)
	}
	if provider := service.Get(context.Background(), "ani_subs_web-selector_1"); provider == nil || provider.Name() != "无ID源" {
		t.Errorf("无稳定 id 源按老 id 取失败: %v", provider)
	}

	// 多订阅带地址后缀时，稳定 id 与旧下标 id 都带同一后缀
	suffixed := buildProvidersFromSubscription(subscription, nil, "https://example.com/css1.json", true)
	suffix := "_" + subscriptionIDSuffix("https://example.com/css1.json")
	if suffixed[0].ID != "ani_subs_web-selector_2k-dongman"+suffix || suffixed[0].LegacyID != "ani_subs_web-selector_0"+suffix {
		t.Errorf("多订阅 id = %+v", suffixed[0])
	}
}
