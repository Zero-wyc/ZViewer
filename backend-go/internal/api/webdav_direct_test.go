package api_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"zviewer/backend/internal/store"
)

// 中转模式 movie-source 不下发带令牌的 directUrl；直链模式才返回
func TestEmbyMovieSourceOmitsDirectURLInRelayMode(t *testing.T) {
	e := newTestEnv(t)
	defer e.teardown()
	owner := e.seedUser(t, "relay-owner", "fixture-password", "user", "active")
	viewer := e.seedUser(t, "relay-viewer", "fixture-password", "user", "active")
	ownerToken := e.token(t, owner, "user", "relay-owner")
	viewerToken := e.token(t, viewer, "user", "relay-viewer")
	e.seedRoom(t, "RELAY001", "active", &owner)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/PlaybackInfo") {
			_, _ = w.Write([]byte(`{"MediaSources":[{"Id":"ms1","Path":"/ep.mkv","MediaStreams":[{"Type":"Audio","Codec":"aac"}]}]}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer upstream.Close()

	apiKey, userID := "fixture-api-key", "u1"
	server := upstream.URL
	mount, err := store.NewMounts(e.conn).Create(context.Background(), store.MountInput{
		UserID: owner, Type: "emby", Name: "emby", ServerURL: &server,
		APIKey: &apiKey, EmbyUserID: &userID,
	})
	if err != nil {
		t.Fatal(err)
	}
	item := "ep1"
	movie, err := store.NewMovies(e.conn).Create(context.Background(), "RELAY001", store.MovieInput{
		URL: "/api/emby/proxy?mountId=" + itoa64(mount.ID) + "&path=" + item, Title: "ep",
		Source: strPtr("emby"), ServerURL: &server, SourceMountID: &mount.ID, Path: &item,
	}, owner)
	if err != nil {
		t.Fatal(err)
	}
	// 把影片快照地址改为公网形态，模拟非内网挂载；直链判定才不会被强制关闭
	if _, err := e.conn.Exec(`UPDATE movie SET serverUrl=? WHERE id=?`, "https://emby.example", movie.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.conn.Exec(`INSERT INTO session(roomId,socketId,role,userId) VALUES('RELAY001','viewer1','viewer',?)`, viewer); err != nil {
		t.Fatal(err)
	}

	// 中转模式（directLink=false）：观众请求 movie-source 不得拿到 directUrl
	relay := e.do(t, "GET", "/api/emby/movie-source?movieId="+itoa64(movie.ID)+"&direct=1", viewerToken, nil)
	if relay.status != http.StatusOK {
		t.Fatalf("movie-source 失败 %d: %s", relay.status, relay.raw)
	}
	if _, hasDirect := relay.body["directUrl"]; hasDirect {
		t.Errorf("中转模式不应下发 directUrl: %s", relay.raw)
	}
	if _, hasResolved := relay.body["resolvedDirectUrl"]; hasResolved {
		t.Errorf("中转模式不应下发 resolvedDirectUrl: %s", relay.raw)
	}
	if relay.body["streamUrl"] == nil {
		t.Errorf("中转模式仍应下发 streamUrl: %s", relay.raw)
	}

	// 直链模式：directUrl 可用（浏览器直连上游必需），且经 API 更新时会失效流解析缓存
	updated := e.do(t, "PUT", "/api/rooms/RELAY001/movies/"+itoa64(movie.ID), ownerToken, map[string]any{
		"directLink": true,
		"url":        "https://emby.example/emby/Videos/" + item + "/stream?static=true&api_key=" + apiKey,
	})
	if updated.status != http.StatusOK {
		t.Fatalf("更新影片失败 %d: %s", updated.status, updated.raw)
	}
	direct := e.do(t, "GET", "/api/emby/movie-source?movieId="+itoa64(movie.ID), viewerToken, nil)
	if direct.status != http.StatusOK {
		t.Fatalf("直链 movie-source 失败 %d: %s", direct.status, direct.raw)
	}
	if got, _ := direct.body["directUrl"].(string); !strings.Contains(got, "api_key="+apiKey) {
		t.Errorf("直链模式应返回可用 directUrl，实际 %v", direct.body["directUrl"])
	}
	// 房间列表 DTO 的 url 永远不会把上游令牌广播给观众
	list := e.do(t, "GET", "/api/rooms/RELAY001/movies", viewerToken, nil)
	if list.status != http.StatusOK {
		t.Fatalf("列表失败 %d: %s", list.status, list.raw)
	}
	if strings.Contains(list.raw, apiKey) {
		t.Errorf("影片列表泄露了上游 API Key: %s", list.raw)
	}
	// 直链影片源仍能正常解析播放地址（不依赖入库 url 带 token）
}
