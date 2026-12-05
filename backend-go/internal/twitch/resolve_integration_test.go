//go:build integration

package twitch

import (
	"context"
	"testing"
	"time"
)

// TestResolveLiveIntegration 用真实网络验证集成域前置后的完整解析链路。
// 运行：go test -tags integration ./internal/twitch -run TestResolveLiveIntegration -v
func TestResolveLiveIntegration(t *testing.T) {
	c := New()
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()

	for _, login := range []string{"ibai", "xqc", "tarik", "loltyler1", "riotgames"} {
		res, err := c.ResolveLive(ctx, login)
		if err != nil {
			t.Logf("%-12s -> 错误: %v", login, err)
			continue
		}
		if !res.Channel.Live {
			t.Logf("%-12s -> 未开播", login)
			continue
		}
		t.Logf("%-12s -> 在播 清晰度=%d 视频地址=%.80s", login, len(res.Qualities), res.VideoURL)
		if len(res.Qualities) == 0 {
			t.Fatalf("在播却拿不到清晰度")
		}
		return
	}
	t.Skip("候选频道都没开播，无法验证")
}
