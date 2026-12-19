// Package room 实现房间的实时业务：生命周期、房主与观众会话、运行时状态、播放记忆
//
// 判断「谁在房间里」只认 session 表的 endedAt IS NULL，不额外维护内存在场表
package room

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
)

// PlaybackMetadata 是播放状态的可选字段，与 PlaybackStateDto 逐字对齐
//
// 可选字段一律用指针 + omitempty：缺值时整键消失，下发 null 会让前端的 `x ?? 默认值` 失效
// 指针同时把「缺省」与 false 区分开
type PlaybackMetadata struct {
	PlaysvideoEnabled *bool   `json:"playsvideoEnabled,omitempty"`
	HostCLIEnabled    *bool   `json:"hostCliEnabled,omitempty"`
	EpID              *int64  `json:"epId,omitempty"`
	SeasonID          *int64  `json:"seasonId,omitempty"`
	SeasonTitle       *string `json:"seasonTitle,omitempty"`
	Preview           *bool   `json:"preview,omitempty"`
	// IsLive 标记直播源（B站直播间 / Twitch 直播），观众端据此跳过进度校正与 seek 同步
	IsLive *bool `json:"isLive,omitempty"`
	// LiveDirect 标记播放线路（true=CLI 本机直连、false=服务器中转）。
	//
	// 必须落进 metadata：它不在 playback_states 的独立列上，只靠这个结构往返。
	// 缺了它，服务端回传的状态会丢线路，观众端 ack/心跳拿到的是 undefined，
	// 被 isSourceChange 判成换源而退回中转——CLI 房间的观众会莫名其妙掉线重载。
	LiveDirect *bool `json:"liveDirect,omitempty"`
}

type Playback struct {
	PlaybackMetadata
	SourceURL       string          `json:"sourceUrl"`
	SourceType      string          `json:"sourceType"`
	AudioURL        *string         `json:"audioUrl,omitempty"`
	Format          *string         `json:"format,omitempty"`
	VideoCodec      *string         `json:"videoCodec,omitempty"`
	AudioCodec      *string         `json:"audioCodec,omitempty"`
	Cid             *int64          `json:"cid,omitempty"`
	IsPlaying       bool            `json:"isPlaying"`
	CurrentTime     float64         `json:"currentTime"`
	PlaybackRate    float64         `json:"playbackRate"`
	Duration        float64         `json:"duration"`
	CurrentQn       *int64          `json:"currentQn,omitempty"`
	AcceptQuality   json.RawMessage `json:"acceptQuality,omitempty"`
	Headers         json.RawMessage `json:"headers,omitempty"`
	NoProxyFallback *bool           `json:"noProxyFallback,omitempty"`
	// IsPreview 必须带 omitempty：恒输出 false 会让 request-state 的 ack 多出字段
	IsPreview      bool    `json:"isPreview,omitempty"`
	PreviewTitle   *string `json:"previewTitle,omitempty"`
	BufferMode     *bool   `json:"bufferMode,omitempty"`
	CurrentMovieID *int64  `json:"currentMovieId,omitempty"`
	// UpdatedAt 是 Unix 毫秒时间戳（对应 DB 的 lastUpdatedAt），用于推算实际进度
	UpdatedAt int64 `json:"updatedAt"`
	// HostSocketID 在 DTO 里恒存在（可为 null），不加 omitempty
	HostSocketID *string `json:"hostSocketId"`
}

// clone 返回深拷贝，避免调用方改动推算副本时污染缓存
func (p *Playback) clone() *Playback {
	cp := *p
	return &cp
}

// cachedPlayback 是内存缓存条目
// 单独记 lastDBWriteAt 与 dirty 用于节流落盘：房主每 500ms 推状态、每 2s 发心跳
// 每次都写 DB 会让 SQLite 成为瓶颈；内存是最新值，DB 只用于重启恢复
type cachedPlayback struct {
	state *Playback
	// A millisecond timestamp can identify multiple different updates.
	revision uint64
	// lastDBWriteAt 是最近一次落盘的时刻（Unix 毫秒），0 表示从未写过
	lastDBWriteAt int64
	// lastHostActivityAt 是最近一次收到房主进度上报/心跳的时刻（Unix 毫秒）
	// 与 UpdatedAt 分开：容差内的采样和 suppressed 心跳不移动时间轴锚点，但仍证明房主在看，清理不能误删
	lastHostActivityAt int64
	// dirty 表示内存已变更但还没落盘
	dirty bool
}

// PlaybackMemory 管理播放状态的内存缓存与 DB 持久化
// 读优先内存；写同步更新内存，按节流窗口异步落盘
type PlaybackMemory struct {
	conn *sql.DB

	mu    sync.Mutex
	cache map[string]*cachedPlayback
	// Serialize snapshots written to SQLite, host updates and deletion so a
	// delayed older flush cannot overwrite a newer write or resurrect cleared data.
	persistMu sync.Mutex
}

// NewPlaybackMemory 构造播放记忆服务
func NewPlaybackMemory(conn *sql.DB) *PlaybackMemory {
	return &PlaybackMemory{conn: conn, cache: make(map[string]*cachedPlayback)}
}

// ErrNoPlayback 表示房间没有任何播放状态
var ErrNoPlayback = errors.New("房间无播放状态")

const playbackColumns = `"roomId", "sourceUrl", "sourceType", "audioUrl", "format",
	"videoCodec", "audioCodec", "cid", "isPlaying", "currentTime", "playbackRate",
	"duration", "currentQn", "acceptQuality", "headers", "noProxyFallback",
	"isPreview", "previewTitle", "bufferMode", "currentMovieId",
	"lastUpdatedAt", "hostSocketId", "metadata"`

// load 读缓存，未命中回落 DB 并回填缓存
func (m *PlaybackMemory) load(ctx context.Context, roomID string) (*Playback, error) {
	m.mu.Lock()
	if c, ok := m.cache[roomID]; ok && c.state != nil {
		cp := c.state.clone()
		m.mu.Unlock()
		return cp, nil
	}
	m.mu.Unlock()

	row := m.conn.QueryRowContext(ctx,
		`SELECT `+playbackColumns+` FROM "playback_states" WHERE "roomId" = ? LIMIT 1`, roomID)
	p, err := scanPlayback(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNoPlayback
	}
	if err != nil {
		return nil, fmt.Errorf("读取播放状态失败: %w", err)
	}

	m.mu.Lock()
	// 并发读同一房间时可能已被别的协程填入，保留先到的那份
	if existing, ok := m.cache[roomID]; ok && existing.state != nil {
		p = existing.state
	} else {
		m.cache[roomID] = &cachedPlayback{
			state:              p,
			lastDBWriteAt:      time.Now().UnixMilli(),
			lastHostActivityAt: time.Now().UnixMilli(),
		}
	}
	cp := p.clone()
	m.mu.Unlock()
	return cp, nil
}

// Advanced 返回按时间推算后的播放状态，房主重连与观众请求状态时使用
//
//	elapsed = (now - lastUpdatedAt) / 1000
//	current = currentTime + elapsed * playbackRate * (isPlaying ? 1 : 0)
//
// 超过总时长视为播完：currentTime 钉在 duration，isPlaying 置 false
func (m *PlaybackMemory) Advanced(ctx context.Context, roomID string) (*Playback, error) {
	p, err := m.load(ctx, roomID)
	if err != nil {
		return nil, err
	}
	if !p.IsPlaying {
		return p, nil
	}
	now := time.Now().UnixMilli()
	elapsed := float64(now-p.UpdatedAt) / 1000
	advanced := p.CurrentTime + elapsed*p.PlaybackRate
	if p.Duration > 0 && advanced >= p.Duration {
		p.CurrentTime = p.Duration
		p.IsPlaying = false
		return p, nil
	}
	p.CurrentTime = advanced
	return p, nil
}

// UpdateHostSocket 更新房主 socket ID，房主重连与断开时调用
//
// 断开时传 nil，状态保留，服务器继续推算进度给观众
// 只 update 不 insert：房间没有播放状态时不做任何事
func (m *PlaybackMemory) UpdateHostSocket(ctx context.Context, roomID string, hostSocketID *string) error {
	m.persistMu.Lock()
	defer m.persistMu.Unlock()
	m.mu.Lock()
	if c, ok := m.cache[roomID]; ok && c.state != nil {
		c.state.HostSocketID = hostSocketID
		c.revision++
	}
	m.mu.Unlock()

	if _, err := m.conn.ExecContext(ctx,
		`UPDATE "playback_states" SET "hostSocketId" = ? WHERE "roomId" = ?`,
		nullableStr(hostSocketID), roomID); err != nil {
		return fmt.Errorf("更新房主 socket 失败: %w", err)
	}
	return nil
}

// HostSocketID 返回缓存里的房主 socket ID（无缓存或未设置返回空串）
func (m *PlaybackMemory) HostSocketID(roomID string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if c, ok := m.cache[roomID]; ok && c.state != nil && c.state.HostSocketID != nil {
		return *c.state.HostSocketID
	}
	return ""
}

// HasCache 判断房间是否有内存缓存条目
// host-heartbeat 的落盘节流依赖它：无缓存说明房主还没广播过完整状态，单凭心跳拼不出 sourceUrl 等字段
func (m *PlaybackMemory) HasCache(roomID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.cache[roomID]
	return ok
}

// ActiveRoomIDs 返回所有有播放状态的房间（供定时广播/清理遍历）
func (m *PlaybackMemory) ActiveRoomIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.cache))
	for roomID := range m.cache {
		out = append(out, roomID)
	}
	return out
}

// IsHostOnline 判断缓存的 hostSocketId 那条连接是否还在线
//
// 与 Service.IsSharerOnline 不同：那个查 session 表判断谁是房主，这个查连接存活
// 清理逻辑必须用这个，重启后从 DB 恢复的 hostSocketId 早已失效
//
// connected 为 nil 时按在线处理
func (m *PlaybackMemory) IsHostOnline(roomID string, connected func(socketID string) bool) bool {
	socketID := m.HostSocketID(roomID)
	if socketID == "" {
		return false
	}
	if connected == nil {
		return true
	}
	return connected(socketID)
}

// cacheStaleThreshold 是判定缓存陈旧的阈值
const cacheStaleThreshold = 10 * time.Minute

// CleanupStaleCache 清理陈旧缓存：房主连接已断开且状态超过 10 分钟未更新
// 脏数据先落盘再删，直接删会丢掉最后 2s 的进度，房主可能只是掉线后重连
func (m *PlaybackMemory) CleanupStaleCache(ctx context.Context, isHostOnline func(roomID string) bool) {
	if isHostOnline == nil {
		isHostOnline = func(string) bool { return false }
	}
	now := time.Now().UnixMilli()

	type stale struct {
		roomID   string
		dirty    bool
		entry    *cachedPlayback
		revision uint64
	}
	var targets []stale

	// The online callback may call IsHostOnline/HostSocketID, which takes m.mu.
	// Never invoke it while holding the playback-cache lock.
	for _, roomID := range m.ActiveRoomIDs() {
		if isHostOnline(roomID) {
			continue
		}
		m.mu.Lock()
		c := m.cache[roomID]
		if c == nil || c.state == nil {
			m.mu.Unlock()
			continue
		}
		// 用房主活动时间判陈旧：连续播放时时间轴锚点可能 10 分钟不动（容差内采样不重锚），
		// 但房主每 5s 的心跳都会刷新活动时间，不能因此把活跃房间的记忆删掉
		lastActivity := c.lastHostActivityAt
		if lastActivity == 0 {
			lastActivity = c.state.UpdatedAt
		}
		if now-lastActivity <= cacheStaleThreshold.Milliseconds() {
			m.mu.Unlock()
			continue
		}
		targets = append(targets, stale{roomID: roomID, dirty: c.dirty, entry: c, revision: c.revision})
		m.mu.Unlock()
	}

	for _, t := range targets {
		if t.dirty {
			if err := m.flushToDB(ctx, t.roomID); err != nil {
				// 落盘失败则本轮不删，下个周期重试
				continue
			}
		}
		if err := m.clearStale(ctx, t.roomID, t.entry, t.revision); err != nil {
			continue
		}
	}
}

// FlushAllDirty 把全部脏数据落盘（进程退出前调用，最多丢 2s 进度）
func (m *PlaybackMemory) FlushAllDirty(ctx context.Context) {
	for _, roomID := range m.ActiveRoomIDs() {
		if err := m.flushToDB(ctx, roomID); err != nil {
			// 退出路径上不因单个房间失败中断其余落盘
			continue
		}
	}
}

// Clear 清除房间的播放记忆（内存 + DB）。关闭房间时调用
func (m *PlaybackMemory) Clear(ctx context.Context, roomID string) error {
	m.persistMu.Lock()
	defer m.persistMu.Unlock()
	m.mu.Lock()
	delete(m.cache, roomID)
	m.mu.Unlock()

	return m.deletePlaybackRow(ctx, roomID)
}

func (m *PlaybackMemory) clearStale(ctx context.Context, roomID string, expected *cachedPlayback, revision uint64) error {
	m.persistMu.Lock()
	defer m.persistMu.Unlock()
	m.mu.Lock()
	c := m.cache[roomID]
	if c != expected || c.revision != revision || c.dirty {
		m.mu.Unlock()
		return nil
	}
	delete(m.cache, roomID)
	m.mu.Unlock()
	return m.deletePlaybackRow(ctx, roomID)
}

func (m *PlaybackMemory) deletePlaybackRow(ctx context.Context, roomID string) error {
	if _, err := m.conn.ExecContext(ctx,
		`DELETE FROM "playback_states" WHERE "roomId" = ?`, roomID); err != nil {
		return fmt.Errorf("清理播放状态失败: %w", err)
	}
	return nil
}

func scanPlayback(row rowScanner) (*Playback, error) {
	var (
		p            Playback
		audioURL     sql.NullString
		format       sql.NullString
		videoCodec   sql.NullString
		audioCodec   sql.NullString
		cid          sql.NullInt64
		currentQn    sql.NullInt64
		acceptQ      sql.NullString
		headers      sql.NullString
		noProxy      sql.NullInt64
		isPreview    sql.NullInt64
		previewTitle sql.NullString
		bufferMode   sql.NullInt64
		currentMovie sql.NullInt64
		lastUpdated  sql.NullInt64
		hostSocket   sql.NullString
		metadata     sql.NullString
		roomID       string
	)
	err := row.Scan(&roomID, &p.SourceURL, &p.SourceType, &audioURL, &format,
		&videoCodec, &audioCodec, &cid, &p.IsPlaying, &p.CurrentTime, &p.PlaybackRate,
		&p.Duration, &currentQn, &acceptQ, &headers, &noProxy,
		&isPreview, &previewTitle, &bufferMode, &currentMovie,
		&lastUpdated, &hostSocket, &metadata)
	if err != nil {
		return nil, err
	}
	p.AudioURL = nullStr(audioURL)
	p.Format = nullStr(format)
	p.VideoCodec = nullStr(videoCodec)
	p.AudioCodec = nullStr(audioCodec)
	p.Cid = nullInt(cid)
	p.CurrentQn = nullInt(currentQn)
	p.AcceptQuality = rawJSONOrNil(acceptQ)
	p.Headers = rawJSONOrNil(headers)
	p.NoProxyFallback = nullBool(noProxy)
	p.IsPreview = isPreview.Int64 != 0
	p.PreviewTitle = nullStr(previewTitle)
	p.BufferMode = nullBool(bufferMode)
	p.CurrentMovieID = nullInt(currentMovie)
	p.UpdatedAt = lastUpdated.Int64
	p.HostSocketID = nullStr(hostSocket)
	if metadata.Valid {
		if err := json.Unmarshal([]byte(metadata.String), &p.PlaybackMetadata); err != nil {
			return nil, fmt.Errorf("读取播放元数据失败: %w", err)
		}
	}
	return &p, nil
}

// rowScanner 是 *sql.Row / *sql.Rows 的公共子集
type rowScanner interface {
	Scan(dest ...any) error
}

func nullStr(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	s := v.String
	return &s
}

func nullInt(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	n := v.Int64
	return &n
}

func nullBool(v sql.NullInt64) *bool {
	if !v.Valid {
		return nil
	}
	b := v.Int64 != 0
	return &b
}

func nullableStr(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}

// rawJSONOrNil 只在值确实是合法 JSON 时透传，解析失败视为没有
func rawJSONOrNil(v sql.NullString) json.RawMessage {
	if !v.Valid || v.String == "" {
		return nil
	}
	if !json.Valid([]byte(v.String)) {
		return nil
	}
	return json.RawMessage(v.String)
}
