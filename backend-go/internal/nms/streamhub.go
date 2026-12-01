package nms

import (
	"bytes"
	"encoding/binary"
	"io"
	"sync"
	"time"
)

// flvTag 是一条待下发的 FLV tag（音视频帧或脚本数据）
type flvTag struct {
	typ  uint8 // 8 音频 / 9 视频 / 18 脚本
	ts   uint32
	data []byte
}

// GOP 缓存上限 12MB / 1200 tag，覆盖 2s 关键帧间隔（8Mbps 约 2MB）
// 与观众晚几秒进来仍能立刻出画面的需求
const (
	maxGOPBytes = 12 << 20
	maxGOPTags  = 1200
)

type flvSub struct {
	ch     chan flvTag
	closed bool
}

type liveStream struct {
	key            string
	lastActivityAt time.Time
	meta           map[string]any
	audioSeq       []byte
	videoSeq       []byte
	gop            []flvTag
	gopBytes       int
	subs           map[*flvSub]struct{}
}

// streamHub 维护「正在推的流 → 订阅者」的映射，并做 GOP 缓存
//
// 所有方法并发安全；广播路径不阻塞：订阅者队列满即丢帧，
// 关键帧丢失则断开该订阅者，让播放器重连重新对齐
type streamHub struct {
	mu           sync.Mutex
	streams      map[string]*liveStream
	stopped      map[string]time.Time
	offlineGrace time.Duration
	now          func() time.Time
}

func newStreamHub() *streamHub {
	return &streamHub{
		streams:      make(map[string]*liveStream, 4),
		stopped:      make(map[string]time.Time),
		offlineGrace: DefaultOfflineGrace,
		now:          time.Now,
	}
}

func (h *streamHub) start(key string) *liveStream {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.streams[key] != nil {
		return nil
	}
	now := h.now()
	for stoppedKey, stoppedAt := range h.stopped {
		if now.Sub(stoppedAt) > h.offlineGrace {
			delete(h.stopped, stoppedKey)
		}
	}
	delete(h.stopped, key)
	// Give a new publisher one idle window to send its first media packet.
	h.streams[key] = &liveStream{key: key, lastActivityAt: now, subs: make(map[*flvSub]struct{}, 2)}
	return h.streams[key]
}

func (h *streamHub) isPublishing(key string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	ls := h.streams[key]
	var lastActivity time.Time
	if ls != nil {
		lastActivity = ls.lastActivityAt
	} else {
		var ok bool
		lastActivity, ok = h.stopped[key]
		if !ok {
			return false
		}
	}
	idle := h.now().Sub(lastActivity)
	if idle < 0 || idle > h.offlineGrace {
		delete(h.stopped, key)
		return false
	}
	return true
}

func (h *streamHub) stop(key string, owner ...*liveStream) {
	h.mu.Lock()
	defer h.mu.Unlock()
	ls := h.streams[key]
	if ls == nil || (len(owner) > 0 && owner[0] != ls) {
		return
	}
	delete(h.streams, key)
	now := h.now()
	// Already-stale connections cannot become online again by closing.
	idle := now.Sub(ls.lastActivityAt)
	if idle >= 0 && idle <= h.offlineGrace {
		h.stopped[key] = now
	} else {
		delete(h.stopped, key)
	}
	for sub := range ls.subs {
		closeSub(sub)
	}
	ls.subs = map[*flvSub]struct{}{}
}

func (h *streamHub) setMetadata(key string, meta map[string]any, owner ...*liveStream) {
	h.mu.Lock()
	defer h.mu.Unlock()
	ls := h.streams[key]
	if ls == nil || (len(owner) > 0 && owner[0] != ls) {
		return
	}
	ls.meta = meta
	// 已在线的订阅者在元数据到达前就订阅了，backlog 里没有
	if tag, err := metadataTag(meta); err == nil {
		h.broadcastLocked(ls, tag, false)
	}
}

// audio / video 返回 false 表示推流码不存在（推流已断开）
func (h *streamHub) audio(key string, ts uint32, payload []byte, owner ...*liveStream) bool {
	if len(payload) == 0 {
		return true
	}
	tag := flvTag{typ: msgAudio, ts: ts, data: payload}

	h.mu.Lock()
	defer h.mu.Unlock()
	ls := h.streams[key]
	if ls == nil || (len(owner) > 0 && owner[0] != ls) {
		return false
	}
	ls.lastActivityAt = h.now()
	if isAudioSequenceHeader(payload) {
		ls.audioSeq = payload
		// 序列头另外留存，供后到的订阅者补齐
		h.broadcastLocked(ls, tag, false)
		return true
	}
	h.broadcastLocked(ls, tag, false)
	return true
}

func (h *streamHub) video(key string, ts uint32, payload []byte, owner ...*liveStream) bool {
	if len(payload) == 0 {
		return true
	}
	tag := flvTag{typ: msgVideo, ts: ts, data: payload}

	h.mu.Lock()
	defer h.mu.Unlock()
	ls := h.streams[key]
	if ls == nil || (len(owner) > 0 && owner[0] != ls) {
		return false
	}
	ls.lastActivityAt = h.now()
	if isVideoSequenceHeader(payload) {
		ls.videoSeq = payload
		// 序列头必须同时广播给已在线的订阅者：他们订阅时 backlog 还是空的，
		// 只缓存不广播就拿不到 avcC，MSE 建不出 init segment，播放器一直黑屏
		h.broadcastLocked(ls, tag, false)
		return true
	}
	keyframe := isKeyFrame(payload)
	if keyframe {
		ls.gop = ls.gop[:0]
		ls.gopBytes = 0
	}
	if len(ls.gop) > 0 || keyframe {
		ls.gop = append(ls.gop, tag)
		ls.gopBytes += len(payload)
		for ls.gopBytes > maxGOPBytes || len(ls.gop) > maxGOPTags {
			ls.gopBytes -= len(ls.gop[0].data)
			ls.gop = ls.gop[1:]
		}
	}
	h.broadcastLocked(ls, tag, keyframe)
	return true
}

func (h *streamHub) broadcastLocked(ls *liveStream, tag flvTag, keyframe bool) {
	for sub := range ls.subs {
		select {
		case sub.ch <- tag:
		default:
			// 队列满：音频帧可丢，视频帧丢失会花屏，直接断开让播放器重连
			if keyframe || tag.typ == msgVideo {
				closeSub(sub)
				delete(ls.subs, sub)
			}
		}
	}
}

func closeSub(sub *flvSub) {
	if sub.closed {
		return
	}
	sub.closed = true
	close(sub.ch)
}

// subscribe 订阅一条流，返回需先补发的历史帧（元数据、序列头、GOP）
// 流不存在时最多等 wait，覆盖 OBS 刚推流、页面同时在拉流的时序
func (h *streamHub) subscribe(key string, wait time.Duration) (*flvSub, []flvTag) {
	deadline := time.Now().Add(wait)
	for {
		h.mu.Lock()
		ls := h.streams[key]
		if ls != nil {
			backlog := make([]flvTag, 0, len(ls.gop)+3)
			if ls.meta != nil {
				if tag, err := metadataTag(ls.meta); err == nil {
					backlog = append(backlog, tag)
				}
			}
			if len(ls.videoSeq) > 0 {
				backlog = append(backlog, flvTag{typ: msgVideo, data: ls.videoSeq})
			}
			if len(ls.audioSeq) > 0 {
				backlog = append(backlog, flvTag{typ: msgAudio, data: ls.audioSeq})
			}
			backlog = append(backlog, ls.gop...)

			sub := &flvSub{ch: make(chan flvTag, 512)}
			ls.subs[sub] = struct{}{}
			h.mu.Unlock()
			return sub, backlog
		}
		h.mu.Unlock()

		if time.Now().After(deadline) {
			return nil, nil
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (h *streamHub) unsubscribe(key string, sub *flvSub) {
	h.mu.Lock()
	defer h.mu.Unlock()
	ls := h.streams[key]
	if ls == nil {
		return
	}
	if _, ok := ls.subs[sub]; ok {
		delete(ls.subs, sub)
		closeSub(sub)
	}
}

// streamKeys 返回当前正在推的流，供诊断日志使用
func (h *streamHub) streamKeys() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	keys := make([]string, 0, len(h.streams))
	for k := range h.streams {
		keys = append(keys, k)
	}
	return keys
}

// RTMP 音视频载荷与 FLV tag body 逐字节相同，看包头即可区分序列头与普通帧
func isVideoSequenceHeader(p []byte) bool {
	if len(p) < 2 {
		return false
	}
	if p[0]&0x80 != 0 { // 扩展 RTMP（HEVC/AV1）：低 4 位是 PacketType，0 = 序列头
		return p[0]&0x0F == 0
	}
	return p[0]&0x0F == 7 && p[1] == 0 // AVC 序列头
}

func isKeyFrame(p []byte) bool {
	if len(p) == 0 {
		return false
	}
	return (p[0]>>4)&0x07 == 1
}

func isAudioSequenceHeader(p []byte) bool {
	if len(p) < 2 {
		return false
	}
	return p[0]>>4 == 10 && p[1] == 0 // AAC 序列头
}

// writeFLVHeader 写 9 字节文件头 + 首帧 prevTagSize(0)
func writeFLVHeader(w io.Writer) error {
	// flags 置音频 0x04 + 视频 0x01：多置位播放器不拒绝，缺位可能不解析对应 tag
	if _, err := w.Write([]byte{'F', 'L', 'V', 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00}); err != nil {
		return err
	}
	return nil
}

func writeFLVTag(w io.Writer, tag flvTag) error {
	buf := make([]byte, 11+len(tag.data)+4)
	buf[0] = tag.typ
	size := len(tag.data)
	buf[1] = byte(size >> 16)
	buf[2] = byte(size >> 8)
	buf[3] = byte(size)
	buf[4] = byte(tag.ts >> 16)
	buf[5] = byte(tag.ts >> 8)
	buf[6] = byte(tag.ts)
	buf[7] = byte(tag.ts >> 24) // 扩展时间戳
	buf[8], buf[9], buf[10] = 0, 0, 0
	copy(buf[11:], tag.data)
	binary.BigEndian.PutUint32(buf[11+size:], uint32(11+size))
	_, err := w.Write(buf)
	return err
}

// metadataTag 把 onMetaData 编码成 FLV 脚本 tag
func metadataTag(meta map[string]any) (flvTag, error) {
	var buf bytes.Buffer
	writeAMF0String(&buf, "onMetaData")
	writeAMF0EcmaArray(&buf, meta)
	return flvTag{typ: msgDataAMF0, ts: 0, data: buf.Bytes()}, nil
}
