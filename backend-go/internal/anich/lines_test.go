package anich

import (
	"context"
	"errors"
	"net/http"
	"testing"
)

func TestVodLineHelpers(t *testing.T) {
	cases := []struct {
		name string
		line VodLine
		want string
	}{
		{
			name: "重复清晰度去重",
			line: VodLine{Caption: "1080P · 1080P", From: "jk-11", Quality: 3, Format: "mp4"},
			want: "1080P · jk-11 · MP4",
		},
		{
			name: "包含的清晰度片段去重",
			line: VodLine{Caption: "全集(全高清-1080P) · 1080P", From: "hb-10", Quality: 3, Format: "hls"},
			want: "全集(全高清-1080P) · hb-10 · HLS",
		},
		{
			name: "保留不同片段",
			line: VodLine{Caption: "先行 · 720P", From: "yk-27", Title: "x", Quality: 2, Format: "mp4"},
			want: "先行 · 720P · yk-27 · MP4",
		},
		{
			name: "无 caption 回退清晰度档位",
			line: VodLine{From: "x", Quality: 2},
			want: "720P · x",
		},
		{
			name: "未知格式不追加",
			line: VodLine{Caption: "高清", Quality: 1, Format: "unknown"},
			want: "高清",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := LineLabel(c.line); got != c.want {
				t.Errorf("LineLabel = %q，期望 %q", got, c.want)
			}
		})
	}

	idA := VodLineID("https://a.test/1.mp4")
	if idA == "" || idA != VodLineID("https://a.test/1.mp4") {
		t.Errorf("VodLineID 不稳定: %q", idA)
	}
	if idA == VodLineID("https://a.test/2.mp4") {
		t.Errorf("不同 URL 的线路 ID 不应相同: %q", idA)
	}

	deduped := UniqueVodLines([]VodLine{
		{URL: "https://a.test/1.mp4", From: "a"},
		{URL: "https://a.test/2.mp4", From: "b"},
		{URL: "https://a.test/1.mp4", From: "c"},
	})
	if len(deduped) != 2 || deduped[0].From != "a" || deduped[1].From != "b" {
		t.Errorf("UniqueVodLines = %+v", deduped)
	}
}

func TestProviderLinesAndSelectLine(t *testing.T) {
	vodJSON := readFixture(t, "vod.json")
	client, hits := newStubClient(t, map[string]stubRoute{
		"/vod/32339/1": {http.StatusOK, vodJSON, "application/json"},
	})
	client.probeCount = 0
	provider := NewProvider(client)
	ctx := context.Background()
	episode := Episode{
		ID:    "32339-1",
		Title: "冒险的终点",
		PlaybackParams: map[string]any{
			"bangumiId": float64(32339),
			"episode":   float64(1),
		},
	}

	lines, err := provider.Lines(ctx, episode)
	if err != nil {
		t.Fatalf("Lines 失败: %v", err)
	}
	if len(lines) != 45 {
		t.Fatalf("去重后线路数 = %d，期望 45（46 条中 1 条 URL 重复）", len(lines))
	}
	first := lines[0]
	if first.Index != 1 || first.ID == "" || first.Label != "1080P · jk-11 · MP4" || first.Quality != 3 || first.Format != "mp4" {
		t.Errorf("首条线路 = %+v", first)
	}
	seen := make(map[string]bool, len(lines))
	for index, line := range lines {
		if line.Index != index+1 {
			t.Errorf("第 %d 条线路 Index = %d", index, line.Index)
		}
		if line.ID == "" || line.Label == "" {
			t.Errorf("第 %d 条线路缺少 ID/Label: %+v", index, line)
		}
		if seen[line.ID] {
			t.Errorf("线路 ID 重复: %s", line.ID)
		}
		seen[line.ID] = true
	}

	// 自动解析仍取排序第一条
	auto, err := provider.PlaybackURL(ctx, episode)
	if err != nil {
		t.Fatalf("自动解析失败: %v", err)
	}
	ranked := expectedVodLines(t, vodJSON)
	if auto.URL != ranked[0].URL {
		t.Errorf("自动线路 = %q，期望排序第一条 %q", auto.URL, ranked[0].URL)
	}

	// 指定非首条线路：返回对应线路而非自动探测结果
	chosen := lines[4]
	chosenID := chosen.ID
	withLine := Episode{
		ID:    episode.ID,
		Title: episode.Title,
		PlaybackParams: map[string]any{
			"bangumiId": float64(32339),
			"episode":   float64(1),
			"lineId":    chosenID,
		},
	}
	selected, err := provider.PlaybackURL(ctx, withLine)
	if err != nil {
		t.Fatalf("按线路解析失败: %v", err)
	}
	if selected.URL == auto.URL {
		t.Errorf("指定线路仍返回自动线路 %q", selected.URL)
	}
	if want := expectedURLByLineID(ranked, chosenID); selected.URL != want {
		t.Errorf("指定线路 URL = %q，期望 %q", selected.URL, want)
	}

	// 未知 / 已失效的 lineId 回退自动线路
	stale := Episode{
		ID:    episode.ID,
		Title: episode.Title,
		PlaybackParams: map[string]any{
			"bangumiId": float64(32339),
			"episode":   float64(1),
			"lineId":    "deadbeef00",
		},
	}
	fallback, err := provider.PlaybackURL(ctx, stale)
	if err != nil {
		t.Fatalf("失效线路解析失败: %v", err)
	}
	if fallback.URL != auto.URL {
		t.Errorf("失效线路回退 = %q，期望自动线路 %q", fallback.URL, auto.URL)
	}

	// 线路列表与解析共用缓存：只请求过一次上游
	if *hits != 1 {
		t.Errorf("上游请求数 = %d，期望 1（线路缓存复用）", *hits)
	}

	// 缺少播放参数
	if _, err := provider.Lines(ctx, Episode{}); !errors.Is(err, ErrMissingPlaybackParams) {
		t.Errorf("缺参数应返回 ErrMissingPlaybackParams，实际 %v", err)
	}
}

func expectedVodLines(t *testing.T, vodJSON []byte) []VodLine {
	t.Helper()
	raw, err := decodeProtoBody(vodJSON)
	if err != nil {
		t.Fatalf("解码 fixture 失败: %v", err)
	}
	items, err := DecodeVodResponse(raw)
	if err != nil {
		t.Fatalf("解析线路 fixture 失败: %v", err)
	}
	return UniqueVodLines(RankVodLines(BuildVodLines(items)))
}

func expectedURLByLineID(lines []VodLine, lineID string) string {
	for _, line := range lines {
		if VodLineID(line.URL) == lineID {
			return line.URL
		}
	}
	return ""
}
