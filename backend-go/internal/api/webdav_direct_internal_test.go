package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"zviewer/backend/internal/openlist"
	"zviewer/backend/internal/store"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func jsonResponse(body string) *http.Response {
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

// 普通 WebDAV 对 AList API 返回 404/401 必须回落到 serverUrl+path 拼接，
// 不能误判成 AList 业务错误把直链模式整体挡死；同时返回按文件名检测的格式
func TestResolveWebDAVDirectLinkFallsBackForPlainServer(t *testing.T) {
	calls := 0
	client := openlist.NewClient()
	client.HTTP.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{
			StatusCode: http.StatusNotFound,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader("not found")),
		}, nil
	})
	noHTTPS := false
	base := "https://dav.example.com/dav"
	mount := &store.Mount{ID: 1, Type: "webdav", ServerURL: &base, HttpsDirect: &noHTTPS}
	s := &Server{Deps: Deps{OpenList: client}}

	directURL, format, err := s.resolveWebDAVDirectLink(context.Background(), mount, base, "/movies/a.mkv")
	if err != nil {
		t.Fatalf("普通 WebDAV 应回落拼接，实际错误 %+v", err)
	}
	if directURL != "https://dav.example.com/dav/movies/a.mkv" || format != "mkv" {
		t.Fatalf("directURL=%q format=%q", directURL, format)
	}
	if calls == 0 {
		t.Fatal("未尝试 AList API 探测")
	}
}

// AList 自己返回的业务信封错误才按 AList 错误上报，不回退拼接
func TestResolveWebDAVDirectLinkReportsAListError(t *testing.T) {
	client := openlist.NewClient()
	client.HTTP.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/api/auth/login":
			return jsonResponse(`{"code":200,"data":{"token":"tok"}}`), nil
		case "/api/fs/get":
			return jsonResponse(`{"code":500,"message":"object not found"}`), nil
		}
		return &http.Response{StatusCode: http.StatusNotFound, Header: make(http.Header),
			Body: io.NopCloser(strings.NewReader("not found"))}, nil
	})
	noHTTPS := false
	base := "https://alist.example.com/dav"
	mount := &store.Mount{
		ID: 2, Type: "webdav", ServerURL: &base, HttpsDirect: &noHTTPS,
		Username: strPtr("alice"), Password: strPtr("secret"),
	}
	s := &Server{Deps: Deps{OpenList: client}}

	_, _, err := s.resolveWebDAVDirectLink(context.Background(), mount, base, "/movies/missing.mkv")
	if err == nil || err.Code != openlist.CodeNotFound {
		t.Fatalf("AList 业务错误应原样上报 NOT_FOUND，实际 %+v", err)
	}
}

// AList 签名直链成功时返回 raw_url 与按真实文件名推断的格式
func TestResolveWebDAVDirectLinkUsesAListRawURL(t *testing.T) {
	client := openlist.NewClient()
	client.HTTP.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/api/auth/login":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			return jsonResponse(`{"code":200,"data":{"token":"tok-` + body["username"] + `"}}`), nil
		case "/api/fs/get":
			return jsonResponse(`{"code":200,"data":{"name":"episode.m3u8","size":10,"raw_url":"https://cdn.example/d/ep.m3u8?sign=1"}}`), nil
		}
		return &http.Response{StatusCode: http.StatusNotFound, Header: make(http.Header),
			Body: io.NopCloser(strings.NewReader("not found"))}, nil
	})
	noHTTPS := false
	base := "https://alist.example.com/dav"
	mount := &store.Mount{
		ID: 3, Type: "webdav", ServerURL: &base, HttpsDirect: &noHTTPS,
		Username: strPtr("alice"), Password: strPtr("secret"),
	}
	s := &Server{Deps: Deps{OpenList: client}}

	directURL, format, err := s.resolveWebDAVDirectLink(context.Background(), mount, base, "/movies/episode.m3u8")
	if err != nil {
		t.Fatalf("AList 直链失败: %+v", err)
	}
	if directURL != "https://cdn.example/d/ep.m3u8?sign=1" || format != "hls" {
		t.Fatalf("directURL=%q format=%q", directURL, format)
	}
}

func TestSanitizeMovieURLStripsUpstreamToken(t *testing.T) {
	cases := []struct {
		name   string
		raw    string
		source string
		want   string
	}{
		{
			name:   "emby api_key 去掉",
			raw:    "http://nas:8096/emby/Videos/1/stream?static=true&api_key=SECRET&MediaSourceId=ms2",
			source: "emby",
			want:   "http://nas:8096/emby/Videos/1/stream?MediaSourceId=ms2&static=true",
		},
		{
			name:   "jellyfin ApiKey 大小写不敏感",
			raw:    "https://jf.example/Videos/1/stream?ApiKey=SECRET&token=tk&ms=x",
			source: "jellyfin",
			want:   "https://jf.example/Videos/1/stream?ms=x",
		},
		{
			name:   "openlist 签名参数不受影响",
			raw:    "https://cdn.example/d/a.mkv?sign=abc",
			source: "openlist",
			want:   "https://cdn.example/d/a.mkv?sign=abc",
		},
	}
	for _, tc := range cases {
		if got := sanitizeMovieURL(tc.raw, tc.source); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}
