//go:build integration

package twitch

import (
	"context"
	"testing"
)

// TestSearchChannelsIntegration 验证频道搜索（含离线频道）走真实 GQL。
func TestSearchChannelsIntegration(t *testing.T) {
	c := New()
	channels, err := c.SearchChannels(context.Background(), "xqc", 10)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(channels) == 0 {
		t.Fatal("搜索结果为空")
	}
	if len(channels) > 10 {
		t.Fatalf("limit 没生效：返回 %d 条", len(channels))
	}
	live := 0
	for _, ch := range channels {
		if ch.Login == "" || ch.DisplayName == "" {
			t.Fatalf("频道字段缺失: %+v", ch)
		}
		if ch.Live {
			live++
		}
	}
	t.Logf("搜索到 %d 个频道，其中直播中 %d 个，首个=%s(%s)",
		len(channels), live, channels[0].DisplayName, channels[0].Login)
}

// TestListVODsIntegration 验证往期直播列表。
func TestListVODsIntegration(t *testing.T) {
	c := New()
	vods, err := c.ListVODs(context.Background(), "xqc", 5)
	if err != nil {
		t.Fatalf("拉取往期直播失败: %v", err)
	}
	if len(vods) == 0 {
		t.Fatal("往期直播为空（该主播可能关闭了录播）")
	}
	for _, v := range vods {
		if !vodIDPattern.MatchString(v.ID) {
			t.Fatalf("vodID 形态异常: %q", v.ID)
		}
		if v.LengthSeconds <= 0 {
			t.Fatalf("时长异常: %+v", v)
		}
	}
	t.Logf("往期直播 %d 条，首条 id=%s 时长=%ds 标题=%.40s",
		len(vods), vods[0].ID, vods[0].LengthSeconds, vods[0].Title)
}

// TestResolveVODIntegration 验证往期直播取流：令牌 → 主清单 → 清晰度。
func TestResolveVODIntegration(t *testing.T) {
	c := New()
	vods, err := c.ListVODs(context.Background(), "xqc", 1)
	if err != nil || len(vods) == 0 {
		t.Skipf("拿不到往期直播，跳过: %v", err)
	}
	result, err := c.ResolveVOD(context.Background(), vods[0].ID)
	if err != nil {
		t.Fatalf("解析往期直播失败: %v", err)
	}
	if result.VideoURL == "" {
		t.Fatal("取流地址为空")
	}
	if len(result.Qualities) == 0 {
		t.Fatal("清晰度为空")
	}
	if result.VOD.LengthSeconds <= 0 {
		t.Fatalf("时长缺失: %+v", result.VOD)
	}
	if result.VOD.OwnerLogin == "" {
		t.Fatalf("主播信息缺失: %+v", result.VOD)
	}
	t.Logf("往期直播解析成功：%s / %d 档清晰度 / 时长 %ds / 主播 %s",
		result.VOD.ID, len(result.Qualities), result.VOD.LengthSeconds, result.VOD.OwnerLogin)
}

// TestExtractVOD 校验录播链接识别（纯逻辑，不依赖网络）。
func TestExtractVOD(t *testing.T) {
	cases := []struct{ in, want string }{
		{"https://www.twitch.tv/videos/2948350880", "2948350880"},
		{"https://twitch.tv/videos/2948350880?t=1h2m", "2948350880"},
		{"https://m.twitch.tv/videos/123", "123"},
		{"2948350880", "2948350880"},
		{"https://www.twitch.tv/xqc", ""},
		{"https://www.twitch.tv/videos/abc", ""},
		{"https://clips.twitch.tv/videos/123", ""},
		{"", ""},
	}
	for _, c := range cases {
		if got := ExtractVOD(c.in); got != c.want {
			t.Fatalf("ExtractVOD(%q) = %q，期望 %q", c.in, got, c.want)
		}
	}
}
