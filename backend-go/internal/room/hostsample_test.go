package room

import (
	"context"
	"encoding/json"
	"math"
	"testing"
	"time"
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
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS01", sample, "host", 0, nil, false)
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
	rebased, err = m.ApplyHostSample(ctx, "ROOMHS01", sample, "host", 0, nil, false)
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
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS02", paused, "host", 0, nil, false)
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
	rebased, err = m.ApplyHostSample(ctx, "ROOMHS02", sped, "host", 0, nil, false)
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
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS03", next, "host", 0, nil, false)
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

// 房主显式强制同步（force=true）要旁路漂移容差重设锚点
func TestHostSampleForceBypassesDriftTolerance(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS06", int64p(1), 10, false)
	m := env.svc.Playback

	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  100,
	}
	if err := m.SetPlayback(ctx, "ROOMHS06", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}
	sample := base
	sample.CurrentTime = 101.5
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS06", sample, "host", 0, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	if !rebased {
		t.Fatal("force=true 必须重设锚点")
	}
	raw, err := m.Raw(ctx, "ROOMHS06")
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(raw.CurrentTime-101.5) > 0.01 {
		t.Fatalf("force 重锚后的进度应为 101.5，实际 %.3f", raw.CurrentTime)
	}
}

// 仅非时间轴元数据变化时必须并入缓存并落盘，同时保留服务器锚点
func TestHostSampleMergesMetadataPreservingAnchor(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS07", int64p(1), 10, false)
	m := env.svc.Playback
	enabled := true
	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  100,
		PlaybackMetadata: PlaybackMetadata{
			PlaysvideoEnabled: &enabled,
		},
	}
	if err := m.SetPlayback(ctx, "ROOMHS07", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}
	before, err := m.Raw(ctx, "ROOMHS07")
	if err != nil {
		t.Fatal(err)
	}

	sample := base
	sample.CurrentTime = 100.5
	disabled := false
	sample.PlaysvideoEnabled = &disabled
	noProxy := true
	sample.NoProxyFallback = &noProxy
	sample.Duration = 1800
	rebased, err := m.ApplyHostSample(ctx, "ROOMHS07", sample, "host", 0, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if rebased {
		t.Fatal("仅元数据变化不应移动时间轴锚点")
	}
	raw, err := m.Raw(ctx, "ROOMHS07")
	if err != nil {
		t.Fatal(err)
	}
	if raw.PlaysvideoEnabled == nil || *raw.PlaysvideoEnabled {
		t.Fatalf("playsvideoEnabled 未并入缓存: %+v", raw.PlaybackMetadata)
	}
	if raw.NoProxyFallback == nil || !*raw.NoProxyFallback {
		t.Fatalf("noProxyFallback 未并入缓存: %+v", raw.PlaybackMetadata)
	}
	if raw.Duration != 1800 {
		t.Fatalf("duration 未并入缓存: %v", raw.Duration)
	}
	if raw.CurrentTime != before.CurrentTime || raw.UpdatedAt != before.UpdatedAt {
		t.Fatalf("时间轴锚点被改动: before=%v/%v after=%v/%v",
			before.CurrentTime, before.UpdatedAt, raw.CurrentTime, raw.UpdatedAt)
	}
	// 元数据变化应立即落盘，重启后不能读到旧策略
	reloaded, err := NewPlaybackMemory(env.db).Raw(ctx, "ROOMHS07")
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.PlaysvideoEnabled == nil || *reloaded.PlaysvideoEnabled || reloaded.Duration != 1800 {
		t.Fatalf("元数据未落盘: %+v", reloaded)
	}
}

// 抑制期心跳只能刷新存活时间，不能把时间轴改回加载中的 0 秒/暂停；活动时间还要能阻止清理误删
func TestSuppressedHeartbeatOnlyRefreshesActivity(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS08", int64p(1), 10, false)
	m := env.svc.Playback
	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  120,
	}
	if err := m.SetPlayback(ctx, "ROOMHS08", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}
	// 人为把更新时间与活动时间拨到 1 小时前
	old := time.Now().Add(-time.Hour).UnixMilli()
	m.mu.Lock()
	c := m.cache["ROOMHS08"]
	c.state.UpdatedAt = old
	c.lastHostActivityAt = old
	m.mu.Unlock()

	// 抑制期上报 0 秒暂停
	if err := m.ApplyHostHeartbeat(ctx, "ROOMHS08", HostHeartbeat{
		CurrentTime: 0, IsPlaying: false, PlaybackRate: 1, Suppressed: true,
	}, 0); err != nil {
		t.Fatal(err)
	}
	raw, err := m.Raw(ctx, "ROOMHS08")
	if err != nil {
		t.Fatal(err)
	}
	if raw.CurrentTime != 120 || !raw.IsPlaying || raw.UpdatedAt != old {
		t.Fatalf("抑制心跳污染了时间轴: %+v", raw)
	}
	// 即使时间轴锚点很旧，房主刚发过抑制心跳就说明人还在，清理不能删
	m.CleanupStaleCache(ctx, func(string) bool { return false })
	if !m.HasCache("ROOMHS08") {
		t.Fatal("有房主活动心跳的缓存不应被清理")
	}
}

// SetPlayback 拿不到运行时影片 ID 时，同源写入应保留既有 currentMovieId；换片才允许清空
func TestSetPlaybackPreservesMovieIDWhenUnknown(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS09", int64p(1), 10, false)
	m := env.svc.Playback
	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		PlaybackRate: 1,
	}
	if err := m.SetPlayback(ctx, "ROOMHS09", base, "host", 0, int64p(42)); err != nil {
		t.Fatal(err)
	}
	if err := m.SetPlayback(ctx, "ROOMHS09", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}
	raw, err := m.Raw(ctx, "ROOMHS09")
	if err != nil {
		t.Fatal(err)
	}
	if raw.CurrentMovieID == nil || *raw.CurrentMovieID != 42 {
		t.Fatalf("同源写入不应抹掉 currentMovieId: %v", raw.CurrentMovieID)
	}
	next := base
	next.SourceURL = "https://example.invalid/b.mp4"
	if err := m.SetPlayback(ctx, "ROOMHS09", next, "host", 0, nil); err != nil {
		t.Fatal(err)
	}
	raw, err = m.Raw(ctx, "ROOMHS09")
	if err != nil {
		t.Fatal(err)
	}
	if raw.CurrentMovieID != nil {
		t.Fatalf("换片时未知影片 ID 应清空旧绑定: %v", *raw.CurrentMovieID)
	}
}

// 非法控制指令/参数不能刷新 UpdatedAt 把进度回拨
func TestInvalidControlDoesNotRewriteTimeline(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS10", int64p(1), 10, false)
	m := env.svc.Playback
	base := Playback{
		SourceURL:    "https://example.invalid/v.mp4",
		SourceType:   "url",
		IsPlaying:    true,
		PlaybackRate: 1,
		CurrentTime:  100,
	}
	if err := m.SetPlayback(ctx, "ROOMHS10", base, "host", 0, nil); err != nil {
		t.Fatal(err)
	}
	before, err := m.Raw(ctx, "ROOMHS10")
	if err != nil {
		t.Fatal(err)
	}
	if err := env.svc.applyControlToPlayback(ctx, "ROOMHS10", "unknown", nil, "host", 0); err != nil {
		t.Fatal(err)
	}
	badSeek := -5.0
	if err := env.svc.applyControlToPlayback(ctx, "ROOMHS10", "seek", &badSeek, "host", 0); err != nil {
		t.Fatal(err)
	}
	badRate := 0.0
	if err := env.svc.applyControlToPlayback(ctx, "ROOMHS10", "rate", &badRate, "host", 0); err != nil {
		t.Fatal(err)
	}
	after, err := m.Raw(ctx, "ROOMHS10")
	if err != nil {
		t.Fatal(err)
	}
	if after.UpdatedAt != before.UpdatedAt || after.CurrentTime != before.CurrentTime {
		t.Fatalf("非法控制改动了时间轴: before=%+v after=%+v", before, after)
	}
}

// 后端重启后运行时状态为空，广播影片列表应回填播放记忆里的 currentMovieId
func TestBroadcastMovieListRestoresCurrentMovieID(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHS11", int64p(1), 10, false)
	env.svc.Playback.SetPlayback(ctx, "ROOMHS11", Playback{
		SourceURL: "https://example.invalid/v.mp4", SourceType: "url", PlaybackRate: 1,
	}, "host", 0, int64p(42))
	env.svc.SetMovieLister(func(context.Context, string) (*MovieList, error) {
		return &MovieList{DTOs: []any{map[string]any{"id": 42}}, IDs: []int64{42}}, nil
	})
	if err := env.svc.BroadcastMovieList(ctx, "ROOMHS11"); err != nil {
		t.Fatal(err)
	}
	if got := env.svc.CurrentMovieID("ROOMHS11"); got != int64(42) {
		t.Fatalf("运行时 currentMovieId 未从播放记忆恢复: %v", got)
	}
}
