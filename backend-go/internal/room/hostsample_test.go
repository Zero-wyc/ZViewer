package room

import (
	"context"
	"encoding/json"
	"math"
	"testing"
)

// 房主的周期上报是「采样」：正常播放中的缓冲噪声不能把服务器时间轴拽偏
func TestHostSampleKeepsServerTimeline(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS01", int64p(1), 10, false)
	m := env.svc.Playback

	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  100,
	}
	if err := m.SetPlayback(ctx, "ROOMHS01", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}

	// 房主落后 1s（缓冲）：在容差内，不 rebase
	sample := base
	sample.CurrentTime = 99
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS01", sample, "host", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if rebased {
		t.Fatal("容差内的噪声不应 rebase")
	}
	advanced, err := m.Advanced(ctx, "ROOMHS01")
	if err != nil {
		t.Fatal(err)
	}
	if advanced.CurrentTime < 100 {
		t.Fatalf("服务器时间轴被房主采样拽回: %.3f", advanced.CurrentTime)
	}

	// 房主跳了 60s：视为 seek，rebase
	sample.CurrentTime = 160
	rebased, err = m.ApplyHostSample(ctx, "ROOMHS01", sample, "host", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !rebased {
		t.Fatal("超过阈值的大跳变应 rebase")
	}
	advanced, err = m.Advanced(ctx, "ROOMHS01")
	if err != nil {
		t.Fatal(err)
	}
	if advanced.CurrentTime < 159 {
		t.Fatalf("seek 未生效: %.3f", advanced.CurrentTime)
	}
}

// 暂停/倍速属于播放意图，必须立刻 rebase，否则观众会继续播
func TestHostSampleRebasesOnIntentChange(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS02", int64p(1), 10, false)
	m := env.svc.Playback

	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  50,
	}
	if err := m.SetPlayback(ctx, "ROOMHS02", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}

	paused := base
	paused.IsPlaying = false
	paused.CurrentTime = 50.2
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS02", paused, "host", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !rebased {
		t.Fatal("暂停必须 rebase")
	}
	raw, err := m.Raw(ctx, "ROOMHS02")
	if err != nil {
		t.Fatal(err)
	}
	if raw.IsPlaying {
		t.Fatal("暂停意图未落到服务器基线")
	}

	sped := base
	sped.PlaybackRate = 1.5
	sped.CurrentTime = 51
	rebased, err = m.ApplyHostSample(ctx, "ROOMHS02", sped, "host", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !rebased {
		t.Fatal("倍速变化必须 rebase")
	}
}

// 换片必须 rebase，即使进度碰巧接近
func TestHostSampleRebasesOnSourceChange(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS03", int64p(1), 10, false)
	m := env.svc.Playback

	base := Playback{
		SourceURL:    "https://example.invalid/a.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  10,
	}
	if err := m.SetPlayback(ctx, "ROOMHS03", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}

	next := base
	next.SourceURL = "https://example.invalid/b.mp4"
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS03", next, "host", 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !rebased {
		t.Fatal("换片必须 rebase")
	}
	raw, err := m.Raw(ctx, "ROOMHS03")
	if err != nil {
		t.Fatal(err)
	}
	if raw.SourceURL != next.SourceURL {
		t.Fatalf("换片后的源未写入: %s", raw.SourceURL)
	}
}

// 心跳同样只做采样：容差内不改锚点
func TestHostHeartbeatKeepsServerTimeline(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS04", int64p(1), 10, false)
	m := env.svc.Playback

	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  200,
	}
	if err := m.SetPlayback(ctx, "ROOMHS04", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}
	before, err := m.Raw(ctx, "ROOMHS04")
	if err != nil {
		t.Fatal(err)
	}

	if err := m.ApplyHostHeartbeat(ctx, "ROOMHS04", HostHeartbeat{
		CurrentTime:  199,
		IsPlaying:    true,
		PlaybackRate: 1,
	}, 0); err != nil {
		t.Fatal(err)
	}
	after, err := m.Raw(ctx, "ROOMHS04")
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(after.CurrentTime-before.CurrentTime) > 0.01 || after.UpdatedAt != before.UpdatedAt {
		t.Fatalf("心跳噪声不应改动锚点: before=%+v after=%+v", before, after)
	}
}

// 广播给观众的必须是服务器时间轴，而不是房主原文；扩展字段要原样保留
func TestServerTimelineStateOverridesHostProgress(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS05", int64p(1), 10, false)
	m := env.svc.Playback
	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  100,
	}
	if err := m.SetPlayback(ctx, "ROOMHS05", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}

	raw := json.RawMessage(`{"currentTime":41,"isPlaying":true,"playbackRate":1,` +
		`"sourceUrl":"https://example.invalid/v.mp4","hostCliEnabled":true,"hostSocketId":"abc"}`)
	out := env.svc.serverTimelineState(ctx, "ROOMHS05", raw)
	var got map[string]any
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatal(err)
	}
	if ct, _ := got["currentTime"].(float64); ct < 99.9 {
		t.Fatalf("广播值应使用服务器时间轴，实际 %v", got["currentTime"])
	}
	if got["hostCliEnabled"] != true {
		t.Error("扩展字段 hostCliEnabled 应原样保留")
	}
	if _, ok := got["hostSocketId"]; ok {
		t.Error("hostSocketId 不应下发给观众")
	}
}
