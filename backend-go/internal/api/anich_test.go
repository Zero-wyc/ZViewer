package api_test

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"zviewer/backend/internal/anich"
)

// AniCh 端点的 HTTP 层验证：鉴权、参数校验、完整片源链路与错误映射。
// 上游一律走假 transport，不触网。

type anichTestResponse struct {
	status      int
	body        []byte
	contentType string
}

type anichTestTransport struct {
	mu     sync.Mutex
	routes map[string]anichTestResponse
	hits   map[string]int
}

func (s *anichTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	// 首次配置发现会先打默认 bootstrap 域名 /check/api；测试不关心具体引导域名，
	// 统一返回指向 anich.test 的配置（带上 BT 搜索地址供 /torrents 使用）
	if req.URL.Path == "/check/api" {
		return &http.Response{
			StatusCode: http.StatusOK,
			Body: io.NopCloser(strings.NewReader(
				`{"baseUrl":"https://anich.test","apis":["https://anich.test"],"torrentSearchApi":"https://torrent.test"}`)),
			Header:  http.Header{"Content-Type": []string{"application/json"}},
			Request: req,
		}, nil
	}
	key := req.URL.Host + req.URL.Path
	s.mu.Lock()
	s.hits[key]++
	route, ok := s.routes[key]
	s.mu.Unlock()
	if !ok {
		route = anichTestResponse{status: http.StatusNotFound, body: []byte("not found"), contentType: "text/plain"}
	}
	return &http.Response{
		StatusCode: route.status,
		Body:       io.NopCloser(bytes.NewReader(route.body)),
		Header:     http.Header{"Content-Type": []string{route.contentType}},
		Request:    req,
	}, nil
}

func (s *anichTestTransport) hitCount(key string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hits[key]
}

func readAnichFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "anich", "testdata", name))
	if err != nil {
		t.Fatalf("读取 AniCh fixture %s 失败: %v", name, err)
	}
	return data
}

func setupAnich(t *testing.T) (*testEnv, *anichTestTransport) {
	t.Helper()
	transport := &anichTestTransport{
		routes: map[string]anichTestResponse{
			"anich.test/check/api": {
				status:      http.StatusOK,
				body:        []byte(`{"baseUrl":"https://anich.test","apis":["https://anich.test"]}`),
				contentType: "application/json",
			},
			"anich.test/bangumi/search": {
				status:      http.StatusOK,
				body:        readAnichFixture(t, "search.bin"),
				contentType: "application/octet-stream",
			},
			"anich.test/bangumi/episodes/32339": {
				status:      http.StatusOK,
				body:        readAnichFixture(t, "episodes.bin"),
				contentType: "application/octet-stream",
			},
			"anich.test/bangumi/detail/32339": {
				status:      http.StatusOK,
				body:        readAnichFixture(t, "detail.json"),
				contentType: "application/json",
			},
			"anich.test/vod/32339/1": {
				status:      http.StatusOK,
				body:        readAnichFixture(t, "vod.json"),
				contentType: "application/json; charset=utf-8",
			},
			"anich.test/vod/32339/404": {
				status:      http.StatusOK,
				body:        nil,
				contentType: "application/octet-stream",
			},
			"anich.test/vod/32339/500": {
				status:      http.StatusInternalServerError,
				body:        []byte(`{"error":true,"message":"boom"}`),
				contentType: "application/json",
			},
		},
		hits: make(map[string]int),
	}
	restore := anich.SetTransport(transport)
	t.Cleanup(restore)

	env := newTestEnv(t)
	t.Cleanup(env.teardown)
	return env, transport
}

func TestAniChRequiresAuth(t *testing.T) {
	env, _ := setupAnich(t)
	for _, path := range []string{
		"/api/stream/anich/sources",
		"/api/stream/anich/search?source=anich&keyword=x",
		"/api/stream/anich/episodes?source=anich&identifier=32339",
		"/api/stream/anich/proxy?url=https%3A%2F%2Fcdn.test%2Fa.mp4",
		"/api/stream/anich/applink?site=bangumi&id=400602",
		"/api/stream/anich/torrents?keyword=x",
	} {
		resp := env.do(t, http.MethodGet, path, "", nil)
		if resp.status != http.StatusUnauthorized {
			t.Errorf("%s 期望 401，实际 %d", path, resp.status)
		}
	}
	resp := env.do(t, http.MethodPost, "/api/stream/anich/resolve", "", map[string]any{})
	if resp.status != http.StatusUnauthorized {
		t.Errorf("resolve 期望 401，实际 %d", resp.status)
	}
}

func TestAniChParamValidation(t *testing.T) {
	env, _ := setupAnich(t)
	id := env.seedUser(t, "anich-validator", "pass-1234", "user", "active")
	token := env.token(t, id, "user", "anich-validator")

	cases := []struct {
		name    string
		method  string
		path    string
		body    any
		status  int
		message string
	}{
		{
			name: "缺 source（搜索）", method: http.MethodGet,
			path: "/api/stream/anich/search?keyword=x", status: 400, message: "缺少 source 参数",
		},
		{
			name: "缺 keyword", method: http.MethodGet,
			path: "/api/stream/anich/search?source=anich", status: 400, message: "缺少 keyword 参数",
		},
		{
			name: "未知数据源", method: http.MethodGet,
			path: "/api/stream/anich/search?source=other&keyword=x", status: 400, message: "未知的数据源",
		},
		{
			name: "缺 identifier", method: http.MethodGet,
			path: "/api/stream/anich/episodes?source=anich", status: 400, message: "缺少 identifier 参数",
		},
		{
			name: "非法 identifier", method: http.MethodGet,
			path: "/api/stream/anich/episodes?source=anich&identifier=abc", status: 400,
			message: "无效的番剧 ID: abc",
		},
		{
			name: "resolve 缺 source", method: http.MethodPost,
			path: "/api/stream/anich/resolve", body: map[string]any{"episode": map[string]any{}},
			status: 400, message: "缺少 source 参数",
		},
		{
			name: "resolve 缺 episode", method: http.MethodPost,
			path: "/api/stream/anich/resolve", body: map[string]any{"source": "anich"},
			status: 400, message: "缺少 episode 参数",
		},
		{
			name: "resolve 未知源", method: http.MethodPost,
			path:   "/api/stream/anich/resolve",
			body:   map[string]any{"source": "other", "episode": map[string]any{"id": "x"}},
			status: 400, message: "未知的数据源",
		},
		{
			name: "resolve 缺播放参数", method: http.MethodPost,
			path: "/api/stream/anich/resolve",
			body: map[string]any{"source": "anich", "episode": map[string]any{
				"id": "x", "title": "x", "playbackParams": map[string]any{},
			}},
			status: 400, message: "缺少播放参数",
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			resp := env.do(t, c.method, c.path, token, c.body)
			if resp.status != c.status {
				t.Fatalf("期望 %d，实际 %d %s", c.status, resp.status, resp.raw)
			}
			if resp.body["message"] != c.message {
				t.Errorf("文案 = %v，期望 %s", resp.body["message"], c.message)
			}
		})
	}
}

func TestAniChFullChain(t *testing.T) {
	env, transport := setupAnich(t)
	id := env.seedUser(t, "anich-user", "pass-1234", "user", "active")
	token := env.token(t, id, "user", "anich-user")

	resp := env.do(t, http.MethodGet, "/api/stream/anich/sources", token, nil)
	if resp.status != http.StatusOK {
		t.Fatalf("sources 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	sources, _ := resp.body["sources"].([]any)
	if len(sources) != 1 {
		t.Fatalf("sources = %v", resp.body["sources"])
	}
	firstSource, _ := sources[0].(map[string]any)
	if firstSource["id"] != "anich" || firstSource["name"] != "AniCh" {
		t.Errorf("数据源 = %v", firstSource)
	}

	resp = env.do(t, http.MethodGet,
		"/api/stream/anich/search?source=anich&keyword="+"%E8%91%AC%E9%80%81%E7%9A%84%E8%8A%99%E8%8E%89%E8%8E%B2", token, nil)
	if resp.status != http.StatusOK {
		t.Fatalf("search 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	results, _ := resp.body["results"].([]any)
	if len(results) != 3 {
		t.Fatalf("搜索结果 = %v", resp.body["results"])
	}
	firstResult, _ := results[0].(map[string]any)
	if firstResult["id"] != "37654" || firstResult["title"] != "葬送的芙莉莲 第二季" || firstResult["source"] != "anich" {
		t.Errorf("首条结果 = %v", firstResult)
	}
	if cover, _ := firstResult["cover"].(string); !strings.HasPrefix(cover, "https://") {
		t.Errorf("封面 = %v", firstResult["cover"])
	}

	resp = env.do(t, http.MethodGet,
		"/api/stream/anich/episodes?source=anich&identifier=32339", token, nil)
	if resp.status != http.StatusOK {
		t.Fatalf("episodes 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	episodes, _ := resp.body["episodes"].([]any)
	if len(episodes) != 28 {
		t.Fatalf("分集数 = %d", len(episodes))
	}
	firstEpisode, _ := episodes[0].(map[string]any)
	if firstEpisode["id"] != "32339-1" || firstEpisode["title"] != "冒险的终点" {
		t.Errorf("首集 = %v", firstEpisode)
	}
	if firstEpisode["episodeNumber"].(float64) != 1 {
		t.Errorf("首集集号 = %v", firstEpisode["episodeNumber"])
	}
	params, _ := firstEpisode["playbackParams"].(map[string]any)
	if params["bangumiId"].(float64) != 32339 || params["episode"].(float64) != 1 {
		t.Errorf("playbackParams = %v", params)
	}
	if sites, _ := params["sites"].([]any); len(sites) == 0 {
		t.Errorf("sites 未返回: %v", params)
	}
	if params["bangumiTitle"] != "葬送的芙莉莲" || params["bgmSubjectId"] != "400602" {
		t.Errorf("详情补充字段 = title:%v bgmSubjectId:%v", params["bangumiTitle"], params["bgmSubjectId"])
	}

	// 第一次解析会打上游 /vod，第二次换标题但同集参数应命中 6 分钟缓存
	resp = env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source":  "anich",
		"episode": firstEpisode,
	})
	if resp.status != http.StatusOK {
		t.Fatalf("resolve 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	resolvedURL, _ := resp.body["url"].(string)
	if !strings.HasPrefix(resolvedURL, "https://") {
		t.Errorf("解析地址 = %v", resp.body)
	}
	if transport.hitCount("anich.test/vod/32339/1") != 1 {
		t.Fatalf("首次 resolve 上游请求数 = %d", transport.hitCount("anich.test/vod/32339/1"))
	}

	renamed := map[string]any{
		"id":             "32339-1",
		"title":          "换了标题",
		"episodeNumber":  1,
		"playbackParams": params,
	}
	resp = env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source":  "anich",
		"episode": renamed,
	})
	if resp.status != http.StatusOK || resp.body["url"] != resolvedURL {
		t.Fatalf("缓存后 resolve = %d %v", resp.status, resp.body)
	}
	if transport.hitCount("anich.test/vod/32339/1") != 1 {
		t.Errorf("同一集换标题不应重新解析，上游请求数 = %d", transport.hitCount("anich.test/vod/32339/1"))
	}

	// 200 但无可用线路 → 404
	resp = env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source": "anich",
		"episode": map[string]any{
			"id": "32339-404", "title": "无线路", "episodeNumber": 404,
			"playbackParams": map[string]any{"bangumiId": 32339, "episode": 404},
		},
	})
	if resp.status != http.StatusNotFound || resp.body["message"] != "无法解析播放地址" {
		t.Fatalf("无线路期望 404，实际 %d %s", resp.status, resp.raw)
	}

	// 上游 5xx → 502，并带上游可读信息
	resp = env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source": "anich",
		"episode": map[string]any{
			"id": "32339-500", "title": "上游异常", "episodeNumber": 500,
			"playbackParams": map[string]any{"bangumiId": 32339, "episode": 500},
		},
	})
	if resp.status != http.StatusBadGateway {
		t.Fatalf("上游异常期望 502，实际 %d %s", resp.status, resp.raw)
	}
	if message, _ := resp.body["message"].(string); !strings.Contains(message, "boom") {
		t.Errorf("502 文案 = %v", resp.body["message"])
	}
}
