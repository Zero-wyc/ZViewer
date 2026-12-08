package proxy

import (
	"testing"
	"time"
)

func TestIsVODManifest(t *testing.T) {
	cases := []struct {
		url  string
		want bool
	}{
		// 点播：usher 主清单与 CloudFront 子清单
		{"https://usher.ttvnw.net/vod/2949752433.m3u8?allow_source=true", true},
		{"https://d3vd9lfkzbru3h.cloudfront.net/x/360p30/index-dvr.m3u8", true},
		// 直播：usher 频道清单与滑动窗口子清单都不能缓存
		{"https://usher.ttvnw.net/api/channel/hls/nacho_dayo.m3u8?token=1", false},
		{"https://video-weaver.example.ttvnw.net/v1/playlist/abc.m3u8", false},
		// 分片不是清单
		{"https://d3vd9lfkzbru3h.cloudfront.net/x/360p30/0.ts", false},
		// 非 Twitch 主机即便路径像点播也不缓存
		{"https://example.com/vod/123.m3u8", false},
	}
	for _, tc := range cases {
		if got := IsVODManifest(tc.url); got != tc.want {
			t.Errorf("IsVODManifest(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

func TestManifestCacheExpires(t *testing.T) {
	url := "https://usher.ttvnw.net/vod/1.m3u8"
	manifestCachePut(url, cacheEntry{
		body:   []byte("#EXTM3U"),
		status: 200,
		expire: time.Now().Add(-time.Second),
	})
	if _, ok := manifestCacheGet(url); ok {
		t.Fatal("expired entry should not be returned")
	}
}

func TestPrimeManifestRejectsLive(t *testing.T) {
	live := "https://usher.ttvnw.net/api/channel/hls/foo.m3u8"
	PrimeManifest(live, []byte("#EXTM3U"), time.Minute)
	if _, ok := manifestCacheGet(live); ok {
		t.Fatal("live manifest must not be cached")
	}
}

func TestFirstSegmentURL(t *testing.T) {
	playlist := []byte("#EXTM3U\n#EXT-X-TARGETDURATION:13\n#EXTINF:12.5,\n0.ts\n#EXTINF:12.5,\n1.ts\n")
	got := firstSegmentURL(playlist, "https://cdn.example/360p30/index-dvr.m3u8")
	want := "https://cdn.example/360p30/0.ts"
	if got != want {
		t.Fatalf("firstSegmentURL = %q, want %q", got, want)
	}
}
