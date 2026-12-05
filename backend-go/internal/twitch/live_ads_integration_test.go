//go:build integration

package twitch

import (
	"context"
	"strings"
	"testing"
	"time"
)

// TestResolveLiveNoStitchedAd 验证取流身份不会拿到「拼接广告清单」。
//
// 背景（实测 2026-12）：用 playerType=site 取流时，Twitch 会在广告时段把
// 一份 MEDIA-SEQUENCE 从 0 重开、只含 "Commercial break in progress" 占位图的
// 清单下发下来，播放器时间线断裂后卡在广告图上不动。改用 embed 身份后上游
// 不再拼接广告，清单序号连续推进。
//
// 运行：go test -tags integration ./internal/twitch -run TestResolveLiveNoStitchedAd -v
func TestResolveLiveNoStitchedAd(t *testing.T) {
	c := New()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	for _, login := range []string{"ibai", "xqc", "tarik", "riotgames", "loltyler1", "summit1g"} {
		res, err := c.ResolveLive(ctx, login)
		if err != nil || res.Channel == nil || !res.Channel.Live || res.VideoURL == "" {
			continue
		}

		master, status, err := c.fetchManifest(ctx, res.VideoURL)
		if err != nil || status != 200 {
			t.Logf("%s 主清单 HTTP %d err=%v", login, status, err)
			continue
		}
		variant := firstVariantURL(master)
		if variant == "" {
			continue
		}
		media, status, err := c.fetchManifest(ctx, variant)
		if err != nil || status != 200 {
			t.Logf("%s 媒体清单 HTTP %d err=%v", login, status, err)
			continue
		}

		if strings.Contains(media, "twitch-stitched-ad") {
			t.Fatalf("%s 的清单里出现了拼接广告，取流身份没生效", login)
		}
		if !strings.Contains(media, "#EXT-X-MEDIA-SEQUENCE:") {
			t.Fatalf("%s 的清单缺少 MEDIA-SEQUENCE，结构异常", login)
		}
		segments := countSegments(media)
		if segments < 4 {
			t.Fatalf("%s 只有 %d 个分片，像是广告清单", login, segments)
		}
		t.Logf("%s 清单正常：%d 个分片，无拼接广告", login, segments)
		return
	}
	t.Skip("候选频道都没开播，无法验证")
}

// firstVariantURL 从主清单里取第一条变体地址。
func firstVariantURL(master string) string {
	lines := strings.Split(master, "\n")
	for i, line := range lines {
		if strings.HasPrefix(strings.TrimSpace(line), "#EXT-X-STREAM-INF") && i+1 < len(lines) {
			return strings.TrimSpace(lines[i+1])
		}
	}
	return ""
}

// countSegments 统计清单里的分片条数（非 # 开头的非空行）。
func countSegments(media string) int {
	n := 0
	for _, line := range strings.Split(media, "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#") {
			n++
		}
	}
	return n
}
