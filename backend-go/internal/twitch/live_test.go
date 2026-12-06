package twitch

import (
	"context"
	"encoding/json"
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
	channelJSON  string
	tokenJSON    string
	videoJSON    string
	vodTokenJSON string
	manifest     string
	manifestHit  bool
	// gqlCalls 记录 GQL 请求次数（合并后会明显少于「一次操作一次请求」）
	gqlCalls int
}

func (f *fakeTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	var body string
	status := http.StatusOK
	switch req.URL.Host {
	case "gql.twitch.tv":
		f.gqlCalls++
		// 批量请求：按数组里每条 operationName 依次返回对应 data，
		// 与真实上游的「数组进、数组出」保持一致。
		raw, _ := io.ReadAll(req.Body)
		var reqs []struct {
			OperationName string `json:"operationName"`
		}
		_ = json.Unmarshal(raw, &reqs)
		parts := make([]string, 0, len(reqs))
		for _, r := range reqs {
			switch r.OperationName {
			case "ChannelInfo":
				parts = append(parts, `{"data":`+orNull(f.channelJSON)+`}`)
			case "PlaybackAccessToken":
				parts = append(parts, `{"data":`+orNull(f.tokenJSON)+`}`)
			case "VideoInfo":
				parts = append(parts, `{"data":`+orNull(f.videoJSON)+`}`)
			case "VideoAccessToken":
				parts = append(parts, `{"data":`+orNull(f.vodTokenJSON)+`}`)
			default:
				parts = append(parts, `{"errors":[{"message":"unsupported operation"}]}`)
			}
		}
		body = "[" + strings.Join(parts, ",") + "]"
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

// orNull 让未配置的响应体落成 JSON null，而不是空串导致的语法错误。
func orNull(s string) string {
	if s == "" {
		return "null"
	}
	return s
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
