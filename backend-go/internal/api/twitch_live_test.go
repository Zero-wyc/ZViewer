package api_test

import (
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"

	"zviewer/backend/internal/api"
	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/config"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/twitch"
)

// twitchTransport 模拟 GQL 与 usher：按 host 分流，记录清单请求次数。
type twitchTransport struct {
	mu          sync.Mutex
	channelJSON string
	tokenJSON   string
	offline     bool
	manifestHit int
}

func (tr *twitchTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	body := ""
	contentType := "application/json"
	switch r.URL.Host {
	case "gql.twitch.tv":
		raw, _ := io.ReadAll(r.Body)
		if strings.Contains(string(raw), "ChannelInfo") {
			body = `[{"data":` + tr.channelJSON + `}]`
		} else {
			body = `[{"data":` + tr.tokenJSON + `}]`
		}
	case "usher.ttvnw.net":
		tr.mu.Lock()
		tr.manifestHit++
		tr.mu.Unlock()
		if tr.offline {
			return &http.Response{
				StatusCode: http.StatusNotFound,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Request:    r,
				Body:       io.NopCloser(strings.NewReader(`[{"error":"Can not find channel"}]`)),
			}, nil
		}
		contentType = "application/vnd.apple.mpegurl"
		body = "#EXTM3U\n#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID=\"720p60\",NAME=\"720p60\"\n" +
			"#EXT-X-STREAM-INF:BANDWIDTH=3422999,RESOLUTION=1280x720\nhttps://x/720.m3u8\n" +
			"#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID=\"480p30\",NAME=\"480p\"\n" +
			"#EXT-X-STREAM-INF:BANDWIDTH=1427999,RESOLUTION=852x480\nhttps://x/480.m3u8\n"
	}
	return &http.Response{
		StatusCode: 200,
		Header:     http.Header{"Content-Type": []string{contentType}},
		Request:    r,
		Body:       io.NopCloser(strings.NewReader(body)),
	}, nil
}

func newTwitchTestServer(t *testing.T, e *testEnv, transport *twitchTransport) {
	t.Helper()
	client := twitch.New()
	client.SetTransport(transport)
	dir := t.TempDir()
	cfg := &config.Config{ProjectRoot: dir, ConfigDir: dir, UploadsDir: dir, AvatarsDir: dir, MediaDir: dir, FrontendDist: dir}
	srv := api.New(api.Deps{
		Cfg: cfg, DB: e.conn, Users: e.users, Settings: store.NewSettings(e.conn),
		Tokens: e.tokens, Auth: auth.NewAuthenticator(e.tokens, e.users),
		Movies: store.NewMovies(e.conn), Rooms: store.NewRooms(e.conn),
		Twitch: client,
	})
	e.handler = srv.Handler()
}

// TestTwitchLiveResolve 覆盖 Twitch 直播端点：参数校验、影片归属、未开播语义。
func TestTwitchLiveResolve(t *testing.T) {
	e := newTestEnv(t)
	defer e.teardown()
	owner := e.seedUser(t, "tw-owner", "fixture-pass", "user", "active")
	outsider := e.seedUser(t, "tw-outsider", "fixture-pass", "user", "active")
	e.seedRoom(t, "TW000001", "active", &owner)
	e.seedRoom(t, "TW000002", "active", &outsider)
	movie := e.seedMovie(t, "TW000001", "twitch", "")
	other := e.seedMovie(t, "TW000002", "twitch", "")
	mustExec := func(query string, args ...any) {
		t.Helper()
		if _, err := e.conn.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	mustExec(`UPDATE "movie" SET "url"='https://www.twitch.tv/shroud' WHERE "id"=?`, movie)
	mustExec(`UPDATE "movie" SET "url"='https://www.twitch.tv/other' WHERE "id"=?`, other)

	transport := &twitchTransport{
		channelJSON: `{"user":{"id":"1","login":"shroud","displayName":"shroud","profileImageURL":"https://avatar","broadcastSettings":{"title":"测试直播"},"stream":{"id":"99","viewersCount":100,"createdAt":"2026-12-05T03:00:00Z","game":{"name":"FPS"},"previewImageURL":"https://x/{height}.jpg"}}}`,
		tokenJSON:   `{"streamPlaybackAccessToken":{"value":"{\"expires\":1796470529,\"geoblock_reason\":\"\"}","signature":"sig"}}`,
	}
	newTwitchTestServer(t, e, transport)

	// 1) 正常解析：返回 HLS 地址与清晰度
	resp := e.do(t, http.MethodGet, "/api/stream/resolve-twitch-live?url=https%3A%2F%2Fwww.twitch.tv%2Fshroud", e.token(t, owner, "user", "fixture"), nil)
	if resp.status != 200 {
		t.Fatalf("status=%d body=%+v", resp.status, resp.body)
	}
	if resp.body["format"] != "hls" {
		t.Fatalf("format=%v", resp.body["format"])
	}
	videoURL, _ := resp.body["videoUrl"].(string)
	if !strings.Contains(videoURL, "usher.ttvnw.net") || !strings.Contains(videoURL, "sig=sig") {
		t.Fatalf("videoUrl=%v", resp.body["videoUrl"])
	}
	if resp.body["title"] != "测试直播" || resp.body["uname"] != "shroud" {
		t.Fatalf("meta missing: %+v", resp.body)
	}
	if resp.body["liveStatus"] != float64(1) {
		t.Fatalf("liveStatus=%v", resp.body["liveStatus"])
	}
	if resp.body["resolvedUrl"] != "https://www.twitch.tv/shroud" {
		t.Fatalf("resolvedUrl=%v", resp.body["resolvedUrl"])
	}

	// 2) 影片归属不匹配：400，且不打上游清单
	transport.mu.Lock()
	transport.manifestHit = 0
	transport.mu.Unlock()
	mismatch := "?url=https%3A%2F%2Fwww.twitch.tv%2Fshroud&movieId=" + strconv.FormatInt(other, 10)
	if resp := e.do(t, http.MethodGet, "/api/stream/resolve-twitch-live"+mismatch, e.token(t, outsider, "user", "fixture"), nil); resp.status != 400 {
		t.Fatalf("mismatch status=%d body=%+v", resp.status, resp.body)
	}
	transport.mu.Lock()
	hit := transport.manifestHit
	transport.mu.Unlock()
	if hit != 0 {
		t.Fatalf("归属不匹配时不应请求上游，实际 %d 次", hit)
	}

	// 3) 非 Twitch 链接：400
	if resp := e.do(t, http.MethodGet, "/api/stream/resolve-twitch-live?url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV1xx411c7mD", e.token(t, owner, "user", "fixture"), nil); resp.status != 400 {
		t.Fatalf("non-twitch status=%d body=%+v", resp.status, resp.body)
	}

	// 4) 未开播：200 + success=false，前端据此提示而不是报解析失败
	transport.channelJSON = `{"user":{"id":"1","login":"shroud","displayName":"shroud","stream":null}}`
	resp = e.do(t, http.MethodGet, "/api/stream/resolve-twitch-live?url=https%3A%2F%2Fwww.twitch.tv%2Fshroud", e.token(t, owner, "user", "fixture"), nil)
	if resp.status != 200 {
		t.Fatalf("offline status=%d body=%+v", resp.status, resp.body)
	}
	if resp.body["liveStatus"] != float64(0) || resp.body["message"] == nil {
		t.Fatalf("offline payload=%+v", resp.body)
	}
}
