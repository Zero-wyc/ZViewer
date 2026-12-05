package twitch

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestExtractLogin(t *testing.T) {
	cases := []struct {
		input string
		want  string
	}{
		{"https://www.twitch.tv/shroud", "shroud"},
		{"https://twitch.tv/shroud", "shroud"},
		{"https://m.twitch.tv/shroud", "shroud"},
		{"https://www.twitch.tv/shroud?referrer=raid", "shroud"},
		{"https://www.twitch.tv/Shroud/", "Shroud"},
		{"shroud", "shroud"},
		{"https://www.twitch.tv/directory/gaming", ""},
		{"https://www.twitch.tv/videos/123456", ""},
		{"https://clips.twitch.tv/SomeSlug", ""},
		{"https://www.bilibili.com/123", ""},
		{"", ""},
	}
	for _, c := range cases {
		if got := ExtractLogin(c.input); got != c.want {
			t.Errorf("ExtractLogin(%q) = %q, want %q", c.input, got, c.want)
		}
	}
}

func TestParseQualities(t *testing.T) {
	manifest := strings.Join([]string{
		`#EXTM3U`,
		`#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p60",NAME="720p60"`,
		`#EXT-X-STREAM-INF:BANDWIDTH=3422999,RESOLUTION=1280x720,VIDEO="720p60"`,
		`https://example/720.m3u8`,
		`#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="480p30",NAME="480p"`,
		`#EXT-X-STREAM-INF:BANDWIDTH=1427999,RESOLUTION=852x480,VIDEO="480p30"`,
		`https://example/480.m3u8`,
		`#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="audio_only"`,
		`#EXT-X-STREAM-INF:BANDWIDTH=160000,VIDEO="audio_only"`,
		`https://example/audio.m3u8`,
	}, "\n")

	got := parseQualities(manifest)
	if len(got) != 3 {
		t.Fatalf("清晰度数量 = %d, want 3: %+v", len(got), got)
	}
	if got[0].ID != 720 || got[1].ID != 480 {
		t.Fatalf("清晰度未按高度降序: %+v", got)
	}
	if got[2].ID != 0 || got[2].Label != "仅音频" {
		t.Fatalf("音频轨应在最后: %+v", got[2])
	}
}

// fakeTransport 按 host 分发 GQL 与 usher 请求，避免测试联网。
type fakeTransport struct {
	channelJSON string
	tokenJSON   string
	manifest    string
	manifestHit bool
}

func (f *fakeTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	var body string
	status := http.StatusOK
	switch req.URL.Host {
	case "gql.twitch.tv":
		// 第一次是 ChannelInfo，第二次是 PlaybackAccessToken。
		// 用 operationName 区分，比按调用次数可靠。
		// Twitch 对数组请求返回数组，单条也要包成 [{"data":…}]。
		raw, _ := io.ReadAll(req.Body)
		if strings.Contains(string(raw), "ChannelInfo") {
			body = `[{"data":` + f.channelJSON + `}]`
		} else {
			body = `[{"data":` + f.tokenJSON + `}]`
		}
	case "usher.ttvnw.net":
		f.manifestHit = true
		body = f.manifest
	default:
		status = http.StatusNotFound
	}
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    req,
	}, nil
}

func newTestClient(t *testing.T, transport *fakeTransport) *Client {
	t.Helper()
	client := New()
	client.SetTransport(transport)
	return client
}

func TestResolveLiveParsesManifest(t *testing.T) {
	transport := &fakeTransport{
		channelJSON: `{"user":{"id":"1","login":"shroud","displayName":"shroud","broadcastSettings":{"title":"hi"},"stream":{"id":"99","viewersCount":100,"createdAt":"2026-12-05T03:00:00Z","game":{"name":"FPS"},"previewImageURL":"https://x/{height}.jpg"}}}`,
		tokenJSON:   `{"streamPlaybackAccessToken":{"value":"{\"expires\":1796470529,\"geoblock_reason\":\"\"}","signature":"sig"}}`,
		manifest:    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nhttps://x/720.m3u8\n",
	}
	client := newTestClient(t, transport)

	result, err := client.ResolveLive(context.Background(), "shroud")
	if err != nil {
		t.Fatalf("ResolveLive 失败: %v", err)
	}
	if !transport.manifestHit {
		t.Fatal("未请求 usher 主清单")
	}
	if !result.Channel.Live || result.Channel.Viewers != 100 {
		t.Fatalf("频道信息异常: %+v", result.Channel)
	}
	if result.Channel.Preview != "https://x/360.jpg" {
		t.Fatalf("预览图占位符未替换: %s", result.Channel.Preview)
	}
	if result.Format != "hls" || !strings.Contains(result.VideoURL, "usher.ttvnw.net") {
		t.Fatalf("取流地址异常: %+v", result)
	}
	if result.ExpiresAt != 1796470529 {
		t.Fatalf("过期时间异常: %d", result.ExpiresAt)
	}
	if len(result.Qualities) != 1 || result.Qualities[0].ID != 720 {
		t.Fatalf("清晰度异常: %+v", result.Qualities)
	}
}

func TestResolveLiveOfflineSkipsPlayback(t *testing.T) {
	transport := &fakeTransport{
		channelJSON: `{"user":{"id":"1","login":"shroud","displayName":"shroud","stream":null}}`,
	}
	client := newTestClient(t, transport)

	result, err := client.ResolveLive(context.Background(), "shroud")
	if err != nil {
		t.Fatalf("未开播不应报错: %v", err)
	}
	if result.Channel.Live || result.VideoURL != "" {
		t.Fatalf("未开播仍返回取流地址: %+v", result)
	}
	if transport.manifestHit {
		t.Fatal("未开播不应请求 usher")
	}
}

func TestResolveLiveChannelNotFound(t *testing.T) {
	transport := &fakeTransport{channelJSON: `{"user":null}`}
	client := newTestClient(t, transport)

	_, err := client.ResolveLive(context.Background(), "nobody")
	if err == nil {
		t.Fatal("频道不存在应报错")
	}
	code, _ := NormalizeResolveError(err)
	if code != "TWITCH_CHANNEL_NOT_FOUND" {
		t.Fatalf("错误码 = %s", code)
	}
}
