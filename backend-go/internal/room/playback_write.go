package room

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"zviewer/backend/internal/store"
)

// MaxHostDriftBeforeRebase 是房主采样与服务器推算值的最大允许偏差（秒）
//
// 服务器是唯一时间轴，房主的周期上报只是「采样」。偏差在这个量级内视为
// 播放器缓冲/掉帧造成的噪声，保留服务器自己的锚点；超过才认为房主真的
// 拖过进度条（CONTROL 丢失或旧客户端），用上报值重设锚点。
const MaxHostDriftBeforeRebase = 3.0

// 落盘节流的两个窗口
// state 是房主侧 500ms 级的高频推送、心跳是 2s 一次，都不该每次都写库
// 内存是最新值，DB 只负责持久化与重启恢复
const (
	// state 写入的落盘间隔
	dbWriteThrottleMS = 2000
	// heartbeatPersistThrottleMS 是心跳落盘间隔，对应 HEARTBEAT_PERSIST_THROTTLE_MS
	// 心跳每 2s 一次，10s 节流保证外推基线足够新鲜
	heartbeatPersistThrottleMS = 10000
)

// normalizePlaybackRate 收敛浮点倍速精度（最多 3 位小数），避免 1.6000000000000005 一类长尾值落库与广播
func normalizePlaybackRate(rate float64) float64 {
	if rate <= 0 || math.IsNaN(rate) || math.IsInf(rate, 0) {
		return rate
	}
	return math.Round(rate*1000) / 1000
}

// SetPlayback 写入房主的完整播放状态，内存加按节流落盘
//
// currentMovieID 由调用方从运行时状态取，播放记忆层不关心影片列表来源
// clientTs 是客户端发出时刻（毫秒），提供时补偿传输延迟
// 调用侧已做显式补偿（watch-together-control）时不要再传，否则二次补偿
func (m *PlaybackMemory) SetPlayback(
	ctx context.Context,
	roomID string,
	state Playback,
	hostSocketID string,
	clientTs int64,
	currentMovieID *int64,
) error {
	now := nowMillis()

	next := state
	if next.PlaybackRate > 0 {
		next.PlaybackRate = normalizePlaybackRate(next.PlaybackRate)
	}
	next.CurrentTime = CompensateTransportDelay(TransportDelayParams{
		CurrentTime:  next.CurrentTime,
		ClientTs:     clientTs,
		PlaybackRate: next.PlaybackRate,
		IsPlaying:    state.IsPlaying,
		Now:          now,
	})
	next.UpdatedAt = now
	if hostSocketID != "" {
		sid := hostSocketID
		next.HostSocketID = &sid
	}

	m.mu.Lock()
	c := m.cache[roomID]
	if c == nil {
		c = &cachedPlayback{}
		m.cache[roomID] = c
	}
	// 保留 hostSocketId：整体覆盖会丢掉 UpdateHostSocket 写入的值
	// 丢了之后 IsHostOnline 对在线房主返回 false，观众端进度会来回跳
	if next.HostSocketID == nil && c.state != nil {
		next.HostSocketID = c.state.HostSocketID
	}
	// 调用方拿不到运行时影片 ID（重启恢复前）时不能把已有的绑定抹掉；
	// 只有换片（源变化）才允许随 nil 清空，避免旧影片 ID 粘到新片上
	if currentMovieID != nil {
		next.CurrentMovieID = currentMovieID
	} else if c.state != nil && c.state.CurrentMovieID != nil &&
		c.state.SourceURL == next.SourceURL && c.state.SourceType == next.SourceType {
		next.CurrentMovieID = c.state.CurrentMovieID
	} else {
		next.CurrentMovieID = nil
	}
	c.state = &next
	c.revision++
	c.dirty = true
	c.lastHostActivityAt = now
	lastWrite := c.lastDBWriteAt
	m.mu.Unlock()

	if now-lastWrite > dbWriteThrottleMS {
		return m.flushToDB(ctx, roomID)
	}
	return nil
}

// HostHeartbeat 是房主心跳携带的轻量进度
type HostHeartbeat struct {
	CurrentTime  float64
	IsPlaying    bool
	PlaybackRate float64
	// Suppressed 表示房主正处于换源/恢复抑制期，只刷新存活时间，不合并进度
	// 此时上报的 currentTime 往往是加载中的 0 或旧值，合入会把服务器时间轴拽回
	Suppressed bool
}

// ApplyHostHeartbeat 把心跳合并进播放记忆，只改进度字段，不覆盖源信息
//
// 心跳携带真实 currentTime，按 10s 节流合并后外推基线保持新鲜
//
// 没有缓存时直接返回不创建：心跳缺 sourceUrl、sourceType，拼不出完整状态
func (m *PlaybackMemory) ApplyHostHeartbeat(
	ctx context.Context,
	roomID string,
	hb HostHeartbeat,
	clientTs int64,
) error {
	now := nowMillis()

	m.mu.Lock()
	c := m.cache[roomID]
	if c == nil || c.state == nil {
		m.mu.Unlock()
		return nil
	}
	// 任何心跳（包括抑制期与容差内噪声）都证明房主仍在，用于陈旧清理判定
	c.lastHostActivityAt = now
	if hb.Suppressed {
		m.mu.Unlock()
		return nil
	}
	reported := CompensateTransportDelay(TransportDelayParams{
		CurrentTime:  hb.CurrentTime,
		ClientTs:     clientTs,
		PlaybackRate: hb.PlaybackRate,
		IsPlaying:    hb.IsPlaying,
		Now:          now,
	})
	// 服务器期望位置：与 Advanced 同口径，只是不再额外取锁
	expected := c.state.CurrentTime
	if c.state.IsPlaying {
		expected += float64(now-c.state.UpdatedAt) / 1000 * c.state.PlaybackRate
	}
	// 心跳不更新房间基准倍速：倍速只由房主显式 rate 控制指令或完整状态广播修改。
	// 否则播放器瞬时倍速（含临时追赶、恢复中间值）会被心跳写成基准，再广播给全房间形成正反馈。
	// 纯进度采样且偏差在容差内：不动锚点。房主缓冲、掉帧、音频时钟漂移都会带来这种噪声，
	// 每次都接受等于把服务器时钟交给房主的播放器
	if hb.IsPlaying == c.state.IsPlaying &&
		math.Abs(reported-expected) <= MaxHostDriftBeforeRebase {
		m.mu.Unlock()
		return nil
	}
	c.state.CurrentTime = reported
	c.state.IsPlaying = hb.IsPlaying
	c.state.UpdatedAt = now
	c.revision++
	shouldFlush := now-c.lastDBWriteAt > heartbeatPersistThrottleMS
	if shouldFlush {
		c.dirty = true
	}
	m.mu.Unlock()

	if shouldFlush {
		return m.flushToDB(ctx, roomID)
	}
	return nil
}

// ApplyHostSample 处理房主周期上报的完整播放状态，语义是「采样」而不是「覆盖」
//
// 返回 rebased 表示是否重设了服务器锚点。只有以下几类情况会重设：
//   - 首次上报（还没有基线）
//   - 换片（sourceUrl / sourceType 变化）
//   - 播放意图变化（isPlaying 或 playbackRate）
//   - 与服务器推算值偏差超过 MaxHostDriftBeforeRebase（房主 seek 但 CONTROL 没到）
//   - 房主显式要求强制同步（force=true，房主「同步进度」按钮）
//
// 其余情况服务器保留自己的时间轴，房主会被 sync-heartbeat 拉回服务器进度。
// 但非时间轴元数据（画质策略/引擎开关/时长等）变化必须并入缓存，否则 2s 心跳会把旧值发回观众。
func (m *PlaybackMemory) ApplyHostSample(
	ctx context.Context,
	roomID string,
	sample Playback,
	hostSocketID string,
	clientTs int64,
	currentMovieID *int64,
	force bool,
) (bool, error) {
	if sample.PlaybackRate > 0 {
		sample.PlaybackRate = normalizePlaybackRate(sample.PlaybackRate)
	}
	current, err := m.Raw(ctx, roomID)
	if errors.Is(err, ErrNoPlayback) {
		return true, m.SetPlayback(ctx, roomID, sample, hostSocketID, clientTs, currentMovieID)
	}
	if err != nil {
		return false, err
	}

	reported := CompensateTransportDelay(TransportDelayParams{
		CurrentTime:  sample.CurrentTime,
		ClientTs:     clientTs,
		PlaybackRate: sample.PlaybackRate,
		IsPlaying:    sample.IsPlaying,
		Now:          nowMillis(),
	})

	sourceChanged := sample.SourceURL != current.SourceURL || sample.SourceType != current.SourceType
	rateChanged := math.Abs(sample.PlaybackRate-current.PlaybackRate) > 0.001
	if force || sourceChanged || sample.IsPlaying != current.IsPlaying || rateChanged {
		sample.CurrentTime = reported
		return true, m.SetPlayback(ctx, roomID, sample, hostSocketID, 0, currentMovieID)
	}

	advanced, err := m.Advanced(ctx, roomID)
	if err != nil {
		return false, err
	}
	if advanced != nil && math.Abs(reported-advanced.CurrentTime) > MaxHostDriftBeforeRebase {
		// 大跳变：房主确实换了位置，接受为新的锚点
		sample.CurrentTime = reported
		return true, m.SetPlayback(ctx, roomID, sample, hostSocketID, 0, currentMovieID)
	}

	// 只有非时间轴字段变化：保留服务器锚点，仅合并新元数据并立刻落盘，
	// 否则缓存与 DB 里还是旧策略，下一次心跳会把观众改回旧值
	if playbackMetaSignature(current) != playbackMetaSignature(&sample) {
		if err := m.mergeHostMetadata(ctx, roomID, sample, hostSocketID, currentMovieID); err != nil {
			return false, err
		}
		return false, nil
	}
	m.touchHostActivity(roomID)
	return false, nil
}

// playbackMetaSignature 返回排除时间轴字段后的状态签名，用于判断元数据是否变化
// 字段顺序由结构体固定，JSON 序列化结果可直接做相等比较
func playbackMetaSignature(p *Playback) string {
	cp := *p
	cp.CurrentTime = 0
	cp.IsPlaying = false
	cp.PlaybackRate = 0
	cp.UpdatedAt = 0
	cp.HostSocketID = nil
	cp.CurrentMovieID = nil
	encoded, err := json.Marshal(cp)
	if err != nil {
		return ""
	}
	return string(encoded)
}

// mergeHostMetadata 把房主上报的非时间轴元数据并入缓存，时间轴锚点保持原样
func (m *PlaybackMemory) mergeHostMetadata(
	ctx context.Context,
	roomID string,
	sample Playback,
	hostSocketID string,
	currentMovieID *int64,
) error {
	m.mu.Lock()
	c := m.cache[roomID]
	if c == nil || c.state == nil {
		m.mu.Unlock()
		return nil
	}
	old := c.state
	merged := sample
	merged.CurrentTime = old.CurrentTime
	merged.IsPlaying = old.IsPlaying
	merged.PlaybackRate = old.PlaybackRate
	merged.UpdatedAt = old.UpdatedAt
	if hostSocketID != "" {
		sid := hostSocketID
		merged.HostSocketID = &sid
	} else {
		merged.HostSocketID = old.HostSocketID
	}
	if currentMovieID != nil {
		merged.CurrentMovieID = currentMovieID
	} else {
		merged.CurrentMovieID = old.CurrentMovieID
	}
	c.state = &merged
	c.revision++
	c.dirty = true
	c.lastHostActivityAt = nowMillis()
	m.mu.Unlock()
	// 元数据变更是低频事件（策略/画质/时长），立即落盘避免重启读到旧字段
	return m.flushToDB(ctx, roomID)
}

// touchHostActivity 刷新房主活动时间，不改时间轴与落盘状态
func (m *PlaybackMemory) touchHostActivity(roomID string) {
	m.mu.Lock()
	if c := m.cache[roomID]; c != nil && c.state != nil {
		c.lastHostActivityAt = nowMillis()
	}
	m.mu.Unlock()
}

// Raw 返回未推算的原始状态，房主重连恢复最后已知进度时用
func (m *PlaybackMemory) Raw(ctx context.Context, roomID string) (*Playback, error) {
	return m.load(ctx, roomID)
}

// FlushToDB 把指定房间的脏数据写入 DB
func (m *PlaybackMemory) FlushToDB(ctx context.Context, roomID string) error {
	return m.flushToDB(ctx, roomID)
}

// flushToDB 把内存状态整行 upsert 到 playback_states
// 必须整行覆盖：按列合并会留下上一部影片的残留字段（例如换了影片 audioUrl 没清）
func (m *PlaybackMemory) flushToDB(ctx context.Context, roomID string) error {
	m.persistMu.Lock()
	defer m.persistMu.Unlock()
	m.mu.Lock()
	c := m.cache[roomID]
	if c == nil || c.state == nil || !c.dirty {
		m.mu.Unlock()
		return nil
	}
	state := c.state.clone()
	revision := c.revision
	m.mu.Unlock()

	metadata, err := json.Marshal(state.PlaybackMetadata)
	if err != nil {
		return fmt.Errorf("编码播放元数据失败: %w", err)
	}
	now := store.FormatSQLiteTime(time.Now())
	_, err = m.conn.ExecContext(ctx, `
		INSERT INTO "playback_states" (
			"roomId", "sourceUrl", "sourceType", "audioUrl", "format",
			"videoCodec", "audioCodec", "cid", "isPlaying", "currentTime",
			"playbackRate", "duration", "currentQn", "acceptQuality", "headers",
			"noProxyFallback", "isPreview", "previewTitle", "bufferMode",
			"currentMovieId", "lastUpdatedAt", "hostSocketId", "updatedAt", "metadata"
		) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT("roomId") DO UPDATE SET
			"sourceUrl" = excluded."sourceUrl",
			"sourceType" = excluded."sourceType",
			"audioUrl" = excluded."audioUrl",
			"format" = excluded."format",
			"videoCodec" = excluded."videoCodec",
			"audioCodec" = excluded."audioCodec",
			"cid" = excluded."cid",
			"isPlaying" = excluded."isPlaying",
			"currentTime" = excluded."currentTime",
			"playbackRate" = excluded."playbackRate",
			"duration" = excluded."duration",
			"currentQn" = excluded."currentQn",
			"acceptQuality" = excluded."acceptQuality",
			"headers" = excluded."headers",
			"noProxyFallback" = excluded."noProxyFallback",
			"isPreview" = excluded."isPreview",
			"previewTitle" = excluded."previewTitle",
			"bufferMode" = excluded."bufferMode",
			"currentMovieId" = excluded."currentMovieId",
			"lastUpdatedAt" = excluded."lastUpdatedAt",
			"hostSocketId" = excluded."hostSocketId",
			"updatedAt" = excluded."updatedAt",
 "metadata" = excluded."metadata"
	`,
		roomID, state.SourceURL, state.SourceType, nullableStr(state.AudioURL),
		nullableStr(state.Format), nullableStr(state.VideoCodec), nullableStr(state.AudioCodec),
		nullIntVal(state.Cid), boolToInt(state.IsPlaying), state.CurrentTime,
		state.PlaybackRate, state.Duration, nullIntVal(state.CurrentQn),
		nullRawJSON(state.AcceptQuality), nullRawJSON(state.Headers),
		nullBoolVal(state.NoProxyFallback), boolToInt(state.IsPreview),
		nullableStr(state.PreviewTitle),
		// bufferMode 是 NOT NULL 列（noProxyFallback 可空），缺失落 0 而非 NULL
		boolToInt(derefBool(state.BufferMode)),
		nullIntVal(state.CurrentMovieID), state.UpdatedAt,
		nullableStr(state.HostSocketID), now, string(metadata),
	)
	if err != nil {
		return fmt.Errorf("写入播放状态失败: %w", err)
	}

	m.mu.Lock()
	// 落盘期间可能又有新写入，只在仍是刚写的那份时清脏标记
	if cur := m.cache[roomID]; cur == c && cur.revision == revision {
		cur.dirty = false
		cur.lastDBWriteAt = nowMillis()
	}
	m.mu.Unlock()
	return nil
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func nullIntVal(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}

func nullBoolVal(v *bool) any {
	if v == nil {
		return nil
	}
	return boolToInt(*v)
}

// derefBool 把可选布尔取成值（缺失按 false），用于 NOT NULL 列
func derefBool(v *bool) bool {
	return v != nil && *v
}

func nullRawJSON(v []byte) any {
	if len(v) == 0 {
		return nil
	}
	return string(v)
}
