package api_test

import (
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"zviewer/backend/internal/api"
	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/config"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/twitch"
)

// twitchBrowseTransport 模拟搜索 / 往期列表 / 录播令牌三条 GQL 查询与 usher 录播清单。
type twitchBrowseTransport struct {
	vodManifestHit int
}

func (tr *twitchBrowseTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	body := ""
	contentType := "application/json"
	switch r.URL.Host {
	case "gql.twitch.tv":
		raw, _ := io.ReadAll(r.Body)
		req := string(raw)
		switch {
		case strings.Contains(req, "ChannelVideos"):
			body = `[{"data":{"user":{"videos":{"edges":[
				{"node":{"id":"2948350880","title":"往期直播标题","lengthSeconds":35441,
				 "previewThumbnailURL":"https://thumb/{height}.jpg","createdAt":"2026-12-03T22:00:44Z",
				 "viewCount":594508,"game":{"name":"Just Chatting"}}}]}}}}]`
		case strings.Contains(req, "VideoInfo"):
			body = `[{"data":{"video":{"id":"2948350880","title":"往期直播标题","lengthSeconds":35441,
				"previewThumbnailURL":"https://thumb/{height}.jpg","createdAt":"2026-12-03T22:00:44Z",
				"viewCount":594508,"game":{"name":"Just Chatting"},
				"owner":{"login":"xqc","displayName":"xQc","profileImageURL":"https://avatar"}}}}]`
		case strings.Contains(req, "VideoAccessToken"):
			body = `[{"data":{"videoPlaybackAccessToken":{"value":"{\"expires\":1796470529}","signature":"vsig"}}}]`
		default: // Search
			body = `[{"data":{"searchFor":{"channels":{"items":[
				{"id":"1","login":"xqc","displayName":"xQc","profileImageURL":"https://avatar",
				 "stream":{"id":"99","viewersCount":1234,"createdAt":"2026-12-05T03:00:00Z",
				 "game":{"name":"Just Chatting"},"previewImageURL":"https://p/{height}.jpg"}},
				{"id":"2","login":"offline_guy","displayName":"OfflineGuy","profileImageURL":"https://avatar2","stream":null}]}}}}]`
		}
	case "usher.ttvnw.net":
		tr.vodManifestHit++
		contentType = "application/vnd.apple.mpegurl"
		body = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3422999,RESOLUTION=1280x720\nhttps://x/720.m3u8\n"
	}
	return &http.Response{
		StatusCode: 200,
		Header:     http.Header{"Content-Type": []string{contentType}},
		Request:    r,
		Body:       io.NopCloser(strings.NewReader(body)),
	}, nil
}

func newTwitchBrowseServer(t *testing.T, e *testEnv, transport *twitchBrowseTransport) {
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

// TestTwitchSearchAndVODs 覆盖频道搜索、往期直播列表与录播取流。
func TestTwitchSearchAndVODs(t *testing.T) {
	e := newTestEnv(t)
	defer e.teardown()
	owner := e.seedUser(t, "twb-owner", "fixture-pass", "user", "active")
	e.seedRoom(t, "TWB00001", "active", &owner)
	transport := &twitchBrowseTransport{}
	newTwitchBrowseServer(t, e, transport)

	// 1) 搜索：直播中与离线频道都要返回
	resp := e.do(t, http.MethodGet, "/api/stream/twitch/search?query=xqc", e.token(t, owner, "user", "fixture"), nil)
	if resp.status != 200 {
		t.Fatalf("搜索 status=%d body=%+v", resp.status, resp.body)
	}
	channels, _ := resp.body["channels"].([]any)
	if len(channels) != 2 {
		t.Fatalf("搜索返回 %d 条，期望 2: %+v", len(channels), resp.body)
	}
	first, _ := channels[0].(map[string]any)
	if first["login"] != "xqc" || first["live"] != true {
		t.Fatalf("首个频道字段异常: %+v", first)
	}
	second, _ := channels[1].(map[string]any)
	if second["live"] != false {
		t.Fatalf("离线频道应返回 live=false: %+v", second)
	}

	// 2) 缺关键词：400
	if resp := e.do(t, http.MethodGet, "/api/stream/twitch/search", e.token(t, owner, "user", "fixture"), nil); resp.status != 400 {
		t.Fatalf("缺关键词 status=%d", resp.status)
	}

	// 3) 往期直播列表
	resp = e.do(t, http.MethodGet, "/api/stream/twitch/vods?login=xqc", e.token(t, owner, "user", "fixture"), nil)
	if resp.status != 200 {
		t.Fatalf("往期列表 status=%d body=%+v", resp.status, resp.body)
	}
	vods, _ := resp.body["vods"].([]any)
	if len(vods) != 1 {
		t.Fatalf("往期列表返回 %d 条: %+v", len(vods), resp.body)
	}
	vod, _ := vods[0].(map[string]any)
	if vod["id"] != "2948350880" || vod["url"] != "https://www.twitch.tv/videos/2948350880" {
		t.Fatalf("往期条目异常: %+v", vod)
	}
	if vod["lengthSeconds"] != float64(35441) {
		t.Fatalf("时长异常: %+v", vod)
	}

	// 4) 录播取流：同一个 resolve 端点按 URL 形态分流
	resp = e.do(t, http.MethodGet,
		"/api/stream/resolve-twitch-live?url=https%3A%2F%2Fwww.twitch.tv%2Fvideos%2F2948350880",
		e.token(t, owner, "user", "fixture"), nil)
	if resp.status != 200 {
		t.Fatalf("录播解析 status=%d body=%+v", resp.status, resp.body)
	}
	if resp.body["isVod"] != true {
		t.Fatalf("isVod 缺失: %+v", resp.body)
	}
	if resp.body["vodId"] != "2948350880" {
		t.Fatalf("vodId=%v", resp.body["vodId"])
	}
	if resp.body["duration"] != float64(35441) {
		t.Fatalf("duration=%v", resp.body["duration"])
	}
	if resp.body["uname"] != "xQc" || resp.body["title"] != "往期直播标题" {
		t.Fatalf("录播元信息异常: %+v", resp.body)
	}
	videoURL, _ := resp.body["videoUrl"].(string)
	if !strings.Contains(videoURL, "/vod/2948350880.m3u8") || !strings.Contains(videoURL, "sig=vsig") {
		t.Fatalf("录播地址异常: %v", videoURL)
	}
	if resp.body["resolvedUrl"] != "https://www.twitch.tv/videos/2948350880" {
		t.Fatalf("resolvedUrl=%v", resp.body["resolvedUrl"])
	}

	// 5) 影片归属：录播 id 不一致时 400，且不打上游清单
	movie := e.seedMovie(t, "TWB00001", "twitch", "")
	if _, err := e.conn.Exec(`UPDATE "movie" SET "url"='https://www.twitch.tv/videos/999' WHERE "id"=?`, movie); err != nil {
		t.Fatal(err)
	}
	transport.vodManifestHit = 0
	mismatch := "?url=https%3A%2F%2Fwww.twitch.tv%2Fvideos%2F2948350880&movieId=" + strconv.FormatInt(movie, 10)
	if resp := e.do(t, http.MethodGet, "/api/stream/resolve-twitch-live"+mismatch, e.token(t, owner, "user", "fixture"), nil); resp.status != 400 {
		t.Fatalf("录播归属不匹配 status=%d body=%+v", resp.status, resp.body)
	}
	if transport.vodManifestHit != 0 {
		t.Fatalf("归属不匹配时不应请求上游，实际 %d 次", transport.vodManifestHit)
	}
}
