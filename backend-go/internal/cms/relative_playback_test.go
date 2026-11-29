package cms

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestResolveRelativeURL(t *testing.T) {
	cases := []struct {
		link   string
		origin string
		api    string
		want   string
	}{
		{"/20230329/10135/index.m3u8", "https://vod.example.com/", "", "https://vod.example.com/20230329/10135/index.m3u8"},
		{"/v/1.mp4?sign=abc", "", "https://cdn.example.com/api.php/provide/vod", "https://cdn.example.com/v/1.mp4?sign=abc"},
		{"//cdn.example.com/v/1.m3u8", "https://vod.example.com/", "", "https://cdn.example.com/v/1.m3u8"},
		{"https://other.example.com/v/1.mp4", "https://vod.example.com/", "", "https://other.example.com/v/1.mp4"},
		{"/v/1.m3u8", "", "", "/v/1.m3u8"},
	}
	for _, item := range cases {
		got := resolveRelativeURL(item.link, item.origin, item.api)
		if got != item.want {
			t.Errorf("resolveRelativeURL(%q) = %q，期望 %q", item.link, got, item.want)
		}
	}
}

// 采集站把 vod_play_url 写成站内相对路径时，点播不能再返回 nil。
func TestPlaybackURLRelativeLink(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"code":0,"list":[{"vod_id":"7","vod_play_from":"线路一","vod_play_url":"第1集$/20230329/10135/index.m3u8"}]}`)
	}))
	defer server.Close()

	site := Site{Key: "rel", Name: "相对地址站", API: server.URL + "/api.php/provide/vod"}
	provider := NewProvider(site)
	playback, err := provider.PlaybackURL(context.Background(), PlaybackParams{VodID: "7", PlayFromIndex: 0, EpisodeIndex: 0})
	if err != nil {
		t.Fatalf("PlaybackURL 失败: %v", err)
	}
	if playback == nil {
		t.Fatal("相对播放地址不该解析失败")
	}
	want := server.URL + "/20230329/10135/index.m3u8"
	if playback.URL != want {
		t.Errorf("播放地址 = %q，期望 %q", playback.URL, want)
	}
	if playback.Format != FormatHLS {
		t.Errorf("格式 = %q，期望 hls", playback.Format)
	}
}
