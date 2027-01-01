package api_test

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"zviewer/backend/internal/anich"
)

// AniCh 弹幕走 HTTP 层的验证：路由层单关键词搜索（不做简繁三路）与结果映射

type anichAPITransport struct {
	mu         sync.Mutex
	searchReqs []string
	fixture    []byte
}

func (a *anichAPITransport) RoundTrip(req *http.Request) (*http.Response, error) {
	// 首次配置发现先打 defaultBootstrap 域名，与配置里的 baseUrl 无关
	if req.URL.Path == "/check/api" {
		return anichAPIResponse(req, http.StatusOK, []byte(`{"baseUrl":"https://anich.test"}`)), nil
	}
	if req.URL.Host == "anich.test" && req.URL.Path == "/bangumi/search" {
		a.mu.Lock()
		a.searchReqs = append(a.searchReqs, req.URL.Query().Get("keyword"))
		a.mu.Unlock()
		return anichAPIResponse(req, http.StatusOK, a.fixture), nil
	}
	return anichAPIResponse(req, http.StatusNotFound, []byte("not found")), nil
}

func (a *anichAPITransport) searchKeywords() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.searchReqs...)
}

func anichAPIResponse(req *http.Request, status int, body []byte) *http.Response {
	return &http.Response{
		StatusCode: status,
		Body:       io.NopCloser(bytes.NewReader(body)),
		Header:     http.Header{"Content-Type": []string{"application/octet-stream"}},
		Request:    req,
	}
}

func TestDanmakuSearchAniChSingleKeyword(t *testing.T) {
	fixture, err := os.ReadFile(filepath.Join("..", "danmaku", "testdata", "anich-search.bin"))
	if err != nil {
		t.Fatalf("读取 AniCh 搜索夹具失败: %v", err)
	}
	transport := &anichAPITransport{fixture: fixture}
	restore := anich.SetTransport(transport)
	t.Cleanup(restore)

	env := newTestEnv(t)
	defer env.teardown()
	id := env.seedUser(t, "danmaku-anich", "pass-1234", "user", "active")
	token := env.token(t, id, "user", "danmaku-anich")

	resp := env.do(t, http.MethodGet,
		"/api/stream/danmaku/search?source=anich&keyword="+url.QueryEscape("孤独摇滚"), token, nil)
	if resp.status != http.StatusOK {
		t.Fatalf("期望 200，实际 %d %s", resp.status, resp.raw)
	}
	results, _ := resp.body["results"].([]any)
	if len(results) != 3 {
		t.Fatalf("结果数 = %d，期望 3: %v", len(results), resp.body["results"])
	}
	first, _ := results[0].(map[string]any)
	if first["id"] != "37654" || first["title"] != "葬送的芙莉莲 第二季" || first["source"] != "anich" {
		t.Errorf("首条 = %v", first)
	}

	// 关键点：AniCh 不做原文/繁体/简体三路并行搜索，只发原始关键词一路
	keywords := transport.searchKeywords()
	if len(keywords) != 1 || keywords[0] != "孤独摇滚" {
		t.Errorf("上游搜索关键词 = %v，期望仅 [孤独摇滚]", keywords)
	}
}
