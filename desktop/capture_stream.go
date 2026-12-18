package main

// 桌面壳内的原生画面采集帧服务。
//
// 房间网页（127.0.0.1:3333）跑在跨源 iframe 里，既读不到壳进程内存里的
// 画面，也拿不到 Go 侧的 io.Writer，所以由壳在回环地址上起一个只暴露
// /capture 的 http.Server：子页面凭一次性 token 建立 WebSocket，壳把
// screencap.Frames 产出的帧（未压缩 I420/NV12，或回退的 JPEG）逐帧推过去。
//
// 这里手写最小 WebSocket 服务端（RFC 6455 握手 + 服务端二进制帧），
// 不引入新依赖；客户端帧一律忽略，只有关闭帧会结束连接。

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"zviewer/desktop/internal/screencap"
)

// websocketGUID 是 RFC 6455 握手固定值，拼在 Sec-WebSocket-Key 后面取 SHA-1。
const websocketGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const (
	// captureCloseFrame 是服务端回给客户端的关闭帧：FIN + opcode 0x8，无负载。
	captureCloseFrame = "\x88\x00"
	// captureWriteTimeout 限制单帧写耗时：子页面卡住时丢帧，而不是拖死采集。
	captureWriteTimeout = 5 * time.Second
	// captureFirstFrameTimeout：开始采集后多久还没出第一帧就判定「这个目标采不到」。
	// 正常目标首帧只要几十毫秒；最小化窗口会一帧不出，等太久页面只会看到黑屏。
	captureFirstFrameTimeout = 2500 * time.Millisecond

	// captureMaxWidth 是推给页面前的等比缩放上限。走 GPU/NV12 时缩放几乎
	// 不花 CPU，页面要 1080p 就给 1080p；回退到 JPEG 时这里仍是省 CPU 的
	// 保守默认值（1080p JPEG 单帧 40ms 以上，1280 宽才落进 60ms 预算）。
	captureMaxWidth = 1280
	// captureMaxClientFrame 限制客户端帧负载：页面只需要发关闭帧/心跳，
	// 大帧声明一律断开，避免本机任意页面借回环 WS 灌内存。
	captureMaxClientFrame = 64 << 10
	// captureClientFrameTimeout 限制「收到帧头后读完这一帧」的耗时。
	captureClientFrameTimeout = 5 * time.Second
	// captureFPS 是没指定时的采集帧率；超过机器能力时 screencap 自己丢帧追赶。
	captureFPS = 20
	// captureMinFPS/captureMaxFPS 是页面能要求的帧率区间。上限放到 60 是为了
	// 让 60Hz 屏幕的鼠标指针、滚动跟着流畅；实际能不能跑满取决于单帧耗时：
	// 1280 宽时 BitBlt+缩放+JPEG 约 40ms 一帧，机器慢就自然掉到二三十帧。
	captureMinFPS = 5
	captureMaxFPS = 60
	// captureQuality 是 JPEG 质量：文字边缘和 70 附近是甜点，再高只涨字节。
	captureQuality = 70
)

// captureStream 是进程内单例的帧服务：同一时刻只允许一路采集会话。
type captureStream struct {
	mu      sync.Mutex
	server  *http.Server
	port    int
	session *captureSession
	// allowedOrigins 是页面 iframe 的合法来源（按后端当前可访问地址计算）。
	// 浏览器握手带 Origin 时必须命中；非浏览器客户端不带 Origin 时仅凭随机会话令牌。
	allowedOrigins map[string]struct{}
}

// captureSession 是一次 StartScreenCapture 对应的采集会话。
// conn 在子页面连上之前为 nil，此期间的帧直接丢弃。
type captureSession struct {
	id     string
	token  string
	cancel context.CancelFunc

	mu   sync.Mutex
	conn net.Conn
}

// ---------------------------------------------------------------- 生命周期

// start 在 127.0.0.1:0 上起帧服务；已启动时幂等返回。
func (s *captureStream) start() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.server != nil {
		return
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return
	}
	server := &http.Server{
		Handler:           s.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	s.server = server
	s.port = listener.Addr().(*net.TCPAddr).Port
	go func() {
		// 监听已建立；Serve 返回通常意味着服务被关闭，忽略即可。
		_ = server.Serve(listener)
	}()
}

// routes 只暴露 /capture，其余路径一律 404。
func (s *captureStream) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/capture", s.handleCapture)
	return mux
}

// stop 关闭会话与监听。shutdown 时调用，保证不留下半截连接。
func (s *captureStream) stop() {
	s.mu.Lock()
	server, session := s.server, s.session
	s.server, s.port, s.session = nil, 0, nil
	s.allowedOrigins = nil
	s.mu.Unlock()
	if session != nil {
		session.close()
	}
	if server != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}
}

// begin 登记一路采集会话并返回监听端口。origins 是页面允许的来源列表。
func (s *captureStream) begin(id, token string, cancel context.CancelFunc, origins []string) (int, error) {
	s.mu.Lock()
	if s.server == nil || s.port == 0 {
		s.mu.Unlock()
		return 0, errors.New("画面采集服务未启动")
	}
	allowed := make(map[string]struct{}, len(origins))
	for _, origin := range origins {
		if normalized := normalizeOrigin(origin); normalized != "" {
			allowed[normalized] = struct{}{}
		}
	}
	s.allowedOrigins = allowed
	// 页面在「保存捕获设置」和「开始共享」连点时会并发发起两路请求，
	// 以前这里直接报「已有画面共享」，用户看到的是莫名其妙的失败。
	// 采集本来同一时刻只留一路，新请求直接接管旧的。
	previous := s.session
	s.session = &captureSession{id: id, token: token, cancel: cancel}
	port := s.port
	s.mu.Unlock()
	if previous != nil {
		if previous.cancel != nil {
			previous.cancel()
		}
		previous.close()
	}
	return port, nil
}

func normalizeOrigin(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return ""
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https":
	default:
		return ""
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host)
}

func (s *captureStream) originAllowed(raw string) bool {
	origin := normalizeOrigin(raw)
	if origin == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.allowedOrigins[origin]
	return ok
}

// finish 结束匹配 id/token 的会话；token 为空表示只按 id 匹配（StopScreenCapture）。
// 会话不存在或已被替换时安全地什么都不做。
func (s *captureStream) finish(id, token string) {
	s.mu.Lock()
	session := s.session
	if session == nil || session.id != id || (token != "" && session.token != token) {
		s.mu.Unlock()
		return
	}
	s.session = nil
	s.mu.Unlock()
	session.close()
}

// publish 把一帧 JPEG 推给当前连接；没有连接或会话已换人时安静丢帧。
func (s *captureStream) publish(id, token string, jpeg []byte) error {
	s.mu.Lock()
	session := s.session
	if session == nil || session.id != id || session.token != token {
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()
	return session.writeFrame(jpeg)
}

// notify 把一条控制消息（JSON）推给当前连接；会话已换人或还没连上时安静丢掉。
func (s *captureStream) notify(id, token, payload string) {
	s.mu.Lock()
	session := s.session
	if session == nil || session.id != id || session.token != token {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	session.writeText(payload)
}

// authorize 校验请求里的 id+token 是否匹配当前运行中的会话。
func (s *captureStream) authorize(id, token string) bool {
	if id == "" || token == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	session := s.session
	if session == nil || session.id != id {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(session.token), []byte(token)) == 1
}

// attach 把升级后的连接挂到会话上；会话已被停止/替换时返回 nil。
// 同一会话已有旧连接时新连接直接接管并关闭旧连接（页面刷新/旧 TCP 半开不再卡死）。
func (s *captureStream) attach(id, token string, conn net.Conn) *captureSession {
	s.mu.Lock()
	session := s.session
	if session == nil || session.id != id || session.token != token {
		s.mu.Unlock()
		return nil
	}
	session.mu.Lock()
	previous := session.conn
	session.conn = conn
	session.mu.Unlock()
	s.mu.Unlock()
	if previous != nil && previous != conn {
		_ = previous.Close()
	}
	return session
}

// disconnect 在客户端连接结束时收尾：只有仍是当前连接（或已被写失败清空）
// 才结束整路采集；被新连接替换掉的旧连接静默退出，不误停新连接。
func (s *captureStream) disconnect(id, token string, conn net.Conn) {
	s.mu.Lock()
	session := s.session
	if session == nil || session.id != id || session.token != token {
		s.mu.Unlock()
		return
	}
	session.mu.Lock()
	if session.conn != nil && session.conn != conn {
		session.mu.Unlock()
		s.mu.Unlock()
		return
	}
	session.conn = nil
	session.mu.Unlock()
	s.mu.Unlock()
	s.finish(id, token)
}

// ---------------------------------------------------------------- 会话写端

// writeFrame 写一帧二进制消息；写失败只关闭连接，不终止采集。
func (c *captureSession) writeFrame(jpeg []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return nil
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(captureWriteTimeout))
	err := writeBinaryFrame(c.conn, jpeg)
	_ = c.conn.SetWriteDeadline(time.Time{})
	if err != nil {
		// 对端断开：关闭连接让读循环收尾，采集由 finish 结束。
		_ = c.conn.Close()
		c.conn = nil
	}
	return nil
}

// writeText 写一条文本消息（JSON）；没有连接时安静丢掉。
// 与 JPEG 帧共用同一把锁，保证控制消息不会插进帧的中间。
func (c *captureSession) writeText(payload string) {
	if payload == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(captureWriteTimeout))
	err := writeTextFrame(c.conn, []byte(payload))
	_ = c.conn.SetWriteDeadline(time.Time{})
	if err != nil {
		_ = c.conn.Close()
		c.conn = nil
	}
}

// writeClose 回一个关闭帧，与帧写入共用锁，避免和 JPEG 帧交错。
func (c *captureSession) writeClose() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(time.Second))
	_, _ = c.conn.Write([]byte(captureCloseFrame))
}

// close 取消采集并断开连接。
func (c *captureSession) close() {
	c.cancel()
	c.mu.Lock()
	conn := c.conn
	c.conn = nil
	c.mu.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
}

// ---------------------------------------------------------------- HTTP 升级

// handleCapture 完成 WebSocket 握手，再把后续 JPEG 帧推给该连接。
func (s *captureStream) handleCapture(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "仅支持 GET", http.StatusMethodNotAllowed)
		return
	}
	if !headerHasToken(r.Header, "Connection", "upgrade") ||
		!headerHasToken(r.Header, "Upgrade", "websocket") {
		http.Error(w, "需要 WebSocket 升级", http.StatusBadRequest)
		return
	}
	// 浏览器握手会带 Origin：只允许当前后端页面（内嵌回环地址/局域网地址）
	// 连接，挡住本机其他站点借回环 WS 偷帧。非浏览器客户端不带 Origin，仍要
	// 凭随机会话令牌通过 authorize。
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" && !s.originAllowed(origin) {
		http.Error(w, "不允许的来源", http.StatusForbidden)
		return
	}
	version := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Version"))
	if version != "13" {
		w.Header().Set("Sec-WebSocket-Version", "13")
		http.Error(w, "仅支持 WebSocket 13", http.StatusUpgradeRequired)
		return
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "缺少 Sec-WebSocket-Key", http.StatusBadRequest)
		return
	}
	if rawKey, err := base64.StdEncoding.DecodeString(key); err != nil || len(rawKey) != 16 {
		http.Error(w, "无效的 Sec-WebSocket-Key", http.StatusBadRequest)
		return
	}
	query := r.URL.Query()
	id, token := query.Get("id"), query.Get("token")
	if !s.authorize(id, token) {
		http.Error(w, "无效的采集会话", http.StatusForbidden)
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "当前服务不支持连接升级", http.StatusInternalServerError)
		return
	}
	conn, _, err := hijacker.Hijack()
	if err != nil {
		return
	}
	// 握手响应必须自己写：Hijack 之后 net/http 不再管这条连接。
	_ = conn.SetWriteDeadline(time.Now().Add(captureWriteTimeout))
	response := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + websocketAcceptKey(key) + "\r\n\r\n"
	if _, err := io.WriteString(conn, response); err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetWriteDeadline(time.Time{})
	session := s.attach(id, token, conn)
	if session == nil {
		_ = conn.Close()
		return
	}
	defer func() {
		// 连接无论怎么结束都收尾，但被新连接顶替的旧连接不能停掉新会话。
		s.disconnect(id, token, conn)
		_ = conn.Close()
	}()
	s.serveClient(conn, session)
}

// serveClient 只读客户端帧：数据帧丢弃，关闭帧结束；不处理 ping/pong。
func (s *captureStream) serveClient(conn net.Conn, session *captureSession) {
	reader := bufio.NewReader(conn)
	for {
		// 页面正常时长期不主动发帧：先等字节（此刻不设超时，避免空闲断链）；
		// 一旦开始收到一帧，再限时读完，防止半截帧一直占着连接。
		if _, err := reader.Peek(1); err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(captureClientFrameTimeout))
		opcode, length, err := readClientFrame(reader)
		if err != nil {
			return
		}
		if length > captureMaxClientFrame {
			return
		}
		// 数据帧与控制帧负载都整体丢弃（不解析内容）。
		if _, err := io.CopyN(io.Discard, reader, int64(length)); err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Time{})
		if opcode == 0x8 { // close
			session.writeClose()
			return
		}
	}
}

// readClientFrame 解析并校验客户端帧头，返回 opcode 与负载长度，负载留给调用方丢弃。
func readClientFrame(reader *bufio.Reader) (byte, uint64, error) {
	var head [2]byte
	if _, err := io.ReadFull(reader, head[:]); err != nil {
		return 0, 0, err
	}
	if head[0]&0x70 != 0 { // RSV 位必须为 0（未协商任何扩展）
		return 0, 0, errors.New("不支持的 WebSocket 扩展帧")
	}
	fin := head[0]&0x80 != 0
	opcode := head[0] & 0x0f
	masked := head[1]&0x80 != 0
	length := uint64(head[1] & 0x7f)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(reader, ext[:]); err != nil {
			return 0, 0, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(reader, ext[:]); err != nil {
			return 0, 0, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if !masked {
		// RFC 6455：客户端发往服务端的帧必须掩码。
		return 0, 0, errors.New("客户端帧未掩码")
	}
	if opcode >= 0x8 && (!fin || length > 125) {
		return 0, 0, errors.New("控制帧格式无效")
	}
	if length > captureMaxClientFrame {
		return 0, 0, errors.New("客户端帧过大")
	}
	var mask [4]byte
	if _, err := io.ReadFull(reader, mask[:]); err != nil {
		return 0, 0, err
	}
	return opcode, length, nil
}

// writeBinaryFrame 写一个 FIN 置位的二进制帧（服务端帧不掩码）。
func writeBinaryFrame(conn net.Conn, payload []byte) error {
	return writeFrameWithOpcode(conn, 0x2, payload)
}

// writeTextFrame 写一个 FIN 置位的文本帧：控制消息（例如采集失败的原因）走这条。
func writeTextFrame(conn net.Conn, payload []byte) error {
	return writeFrameWithOpcode(conn, 0x1, payload)
}

// writeFrameWithOpcode 写帧；帧头最长 10 字节：2 字节基础头 + 8 字节扩展长度。
func writeFrameWithOpcode(conn net.Conn, opcode byte, payload []byte) error {
	var header [10]byte
	header[0] = 0x80 | opcode // FIN=1
	headerSize := 2
	switch size := len(payload); {
	case size < 126:
		header[1] = byte(size)
	case size <= 0xFFFF:
		header[1] = 126
		binary.BigEndian.PutUint16(header[2:4], uint16(size))
		headerSize = 4
	default:
		header[1] = 127
		binary.BigEndian.PutUint64(header[2:10], uint64(size))
		headerSize = 10
	}
	// 用 net.Buffers 一次写出头+负载，避免帧头单独成小包。
	buffers := net.Buffers{header[:headerSize], payload}
	_, err := buffers.WriteTo(conn)
	return err
}

// websocketAcceptKey 计算 Sec-WebSocket-Accept。
func websocketAcceptKey(key string) string {
	sum := sha1.Sum([]byte(key + websocketGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

// headerHasToken 判断逗号分隔的头里是否有某个 token（大小写不敏感）。
func headerHasToken(header http.Header, name, token string) bool {
	for _, value := range header.Values(name) {
		for _, part := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

// ---------------------------------------------------------------- App 绑定

// Screens 列出本机显示器，供子页面「指定显示器」下拉使用。
func (a *App) Screens() ([]screencap.Screen, error) {
	return screencap.Screens()
}

// CaptureOptions 是页面「捕获设置」弹窗传下来的采集参数；零值表示沿用默认。
type CaptureOptions struct {
	FPS      int    `json:"fps"`
	MaxWidth int    `json:"maxWidth"`
	Quality  int    `json:"quality"`
	Method   string `json:"method"`
}

// ValidateCaptureTarget 在真正切换采集前先检查目标能不能采：
// 页面「共享中改采集设置」时，如果新目标不可用（比如窗口已最小化），
// 必须原样保留正在跑的那一路，而不是先停掉再报错。
// 返回空串表示可以采集，否则是要回给页面的原因。
func (a *App) ValidateCaptureTarget(kind string, target string) string {
	targetSpec, err := parseCaptureTarget(kind, target)
	if err != nil {
		return err.Error()
	}
	if targetSpec.Kind == "window" {
		return windowCaptureBlocker(targetSpec.HWND)
	}
	return ""
}

// StartScreenCapture 用默认参数启动一路原生画面采集。
func (a *App) StartScreenCapture(id string, kind string, target string) (string, error) {
	return a.startScreenCapture(id, kind, target, screencap.Options{
		FPS:      captureFPS,
		MaxWidth: captureMaxWidth,
		Quality:  captureQuality,
	})
}

// StartScreenCaptureWithOptions 按页面给的参数启动采集；越界的值夹回安全范围，
// 免得页面传 4K@60 把帧率和带宽打满。
func (a *App) StartScreenCaptureWithOptions(id string, kind string, target string, options CaptureOptions) (string, error) {
	return a.startScreenCapture(id, kind, target, captureOptions(options))
}

// captureOptions 把页面参数夹到安全范围；没给（0 或负数）就用默认值。
func captureOptions(options CaptureOptions) screencap.Options {
	clamp := func(value, min, max, fallback int) int {
		if value <= 0 {
			return fallback
		}
		if value < min {
			return min
		}
		if value > max {
			return max
		}
		return value
	}
	return screencap.Options{
		FPS:      clamp(options.FPS, captureMinFPS, captureMaxFPS, captureFPS),
		MaxWidth: clamp(options.MaxWidth, 320, 3840, captureMaxWidth),
		Quality:  clamp(options.Quality, 30, 95, captureQuality),
		// 页面的「抓取方式」原样下传，screencap 自己会把看不懂的值收成 BitBlt。
		Method: strings.ToLower(strings.TrimSpace(options.Method)),
		// 壳和页面在同一台机器上，帧只走本机回环：不编码，直接送 I420/NV12，
		// 页面把它包成 VideoFrame 就能出帧。JPEG 仍然保留在 screencap 里做回退。
		Raw: true,
	}
}

// startScreenCapture 启动一路原生画面采集并返回子页面要连的 ws 地址。
// kind 为 screen（整个虚拟桌面）/ monitor（target 是显示器序号）/
// window（target 是 hwnd 十六进制，可带 0x 前缀）。
func (a *App) startScreenCapture(id string, kind string, target string, options screencap.Options) (string, error) {
	if len(id) < 8 || len(id) > 100 {
		return "", errors.New("无效的共享请求")
	}
	targetSpec, err := parseCaptureTarget(kind, target)
	if err != nil {
		return "", err
	}
	// 最小化窗口一帧都抓不到（PrintWindow 没有客户区可读），与其让页面等成黑屏，
	// 不如在开始采集前就把原因回给页面。
	if targetSpec.Kind == "window" {
		if reason := windowCaptureBlocker(targetSpec.HWND); reason != "" {
			return "", errors.New(reason)
		}
	}
	token, err := newCaptureToken()
	if err != nil {
		return "", err
	}
	// 正常路径下 startup 已经起过；这里再兜一层，避免监听瞬时失败后永久不可用。
	a.captureStream.start()
	ctx, cancel := a.appContext()
	port, err := a.captureStream.begin(id, token, cancel, a.captureOrigins())
	if err != nil {
		cancel()
		return "", err
	}
	// 采集侧的诊断（GPU 通路翻转、桌面复制丢失、退避与恢复）只有壳能写盘，
	// 接到 share-diag.log 上：CPU 占用异常时第一眼要看的就是这几行。
	options.Logf = func(line string) { _ = a.ShareDiag(line) }
	// 首帧看门狗：2.5 秒还没有一帧就通过 ws 告诉页面真实原因，
	// 页面据此直接报错，而不是等超时后回退系统选择器。
	firstFrame := make(chan struct{})
	var firstFrameOnce sync.Once
	go func() {
		select {
		case <-firstFrame:
		case <-ctx.Done():
		case <-time.After(captureFirstFrameTimeout):
			message := "没有从所选目标拿到画面"
			if targetSpec.Kind == "window" {
				message = "没有从所选窗口拿到画面，请确认窗口没有最小化、也没有被遮挡后重试"
			} else if targetSpec.Kind == "monitor" {
				message = "没有从所选显示器拿到画面，请确认显示器已开启后重试"
			}
			_ = a.ShareDiag(fmt.Sprintf(
				"capture first frame timeout: kind=%s target=%s", kind, target))
			a.captureStream.notify(id, token, captureErrorMessage(message))
			cancel()
		}
	}()
	go func() {
		// 每 5 秒把实际交付帧率写进诊断日志：页面上的“采集帧率”来自 WebRTC
		// 统计，出问题时看不出瓶颈在抓屏、编码还是页面，这里给一个直接读数。
		frames := 0
		bytes := 0
		// format 是最近一帧的线格式：3=NV12（GPU 通路）、2=I420（CPU 通路）、
		// 1=JPEG。写进报告是为了让「此刻到底走没走 GPU」一眼可查——两条通路
		// 的帧率和帧大小完全一样，以前只能靠 CPU 占用反推。
		format := byte(0)
		started := time.Now()
		_ = a.ShareDiag(fmt.Sprintf("capture loop start: kind=%s target=%s", kind, target))
		lastReport := started
		report := func() {
			elapsed := time.Since(lastReport).Seconds()
			if elapsed <= 0 {
				return
			}
			avgKB := 0.0
			if frames > 0 {
				avgKB = float64(bytes) / float64(frames) / 1024
			}
			path := "unknown"
			switch format {
			case 3:
				path = "nv12(gpu)"
			case 2:
				path = "i420(cpu)"
			case 1:
				path = "jpeg(cpu)"
			}
			_ = a.ShareDiag(fmt.Sprintf(
				"capture fps: %.1f (frames=%d, %.0f KB/frame, path=%s, settings fps=%d width=%d quality=%d)",
				float64(frames)/elapsed, frames, avgKB, path, options.FPS, options.MaxWidth, options.Quality))
			frames, bytes, lastReport = 0, 0, time.Now()
		}
		err := screencap.Frames(ctx, targetSpec, options, func(jpeg []byte) error {
			if len(jpeg) == 0 {
				return nil
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			frames++
			bytes += len(jpeg)
			if len(jpeg) > 1 {
				format = jpeg[1]
			}
			firstFrameOnce.Do(func() { close(firstFrame) })
			if time.Since(lastReport) >= 5*time.Second {
				report()
			}
			return a.captureStream.publish(id, token, jpeg)
		})
		if frames > 0 {
			report()
			_ = a.ShareDiag(fmt.Sprintf("capture ended after %s", time.Since(started).Round(time.Second)))
		} else if ctx.Err() == nil {
			// 一帧都没出：以前这里什么都不留，页面只会看到黑屏，
			// 排查时只能靠猜。把目标和错误原样记下来。
			detail := "no frames"
			if err != nil {
				detail = err.Error()
			}
			_ = a.ShareDiag(fmt.Sprintf(
				"capture produced nothing: kind=%s target=%s err=%s", kind, target, detail))
		}
		// 采集结束（正常停止或出错）都要清会话并通知页面；
		// ctx 已取消时不把 context canceled 当成错误文案。
		message := ""
		if err != nil && ctx.Err() == nil {
			message = captureFailureMessage(err)
			if frames == 0 {
				// 一帧都没有时页面还在等首帧：把真实原因直接推过去，
				// 不然用户只能看到「没有从所选窗口拿到画面」这种泛泛提示。
				a.captureStream.notify(id, token, captureErrorMessage(message))
			}
		}
		cancel()
		a.captureStream.finish(id, token)
		a.emitEvent("share-video-ended", id, message)
	}()
	return captureWebSocketURL(port, id, token), nil
}

// appContext 返回可取消的壳生命周期 context；窗口尚未启动（测试或极早调用）时
// 用 Background，避免 context.WithCancel(nil) panic。
func (a *App) appContext() (context.Context, context.CancelFunc) {
	if a.ctx != nil {
		return context.WithCancel(a.ctx)
	}
	return context.WithCancel(context.Background())
}

// captureOrigins 汇总浏览器可能加载后端页面的来源：内嵌回环地址、主地址与
// 局域网地址。采集 WebSocket 只接受这些 Origin。
func (a *App) captureOrigins() []string {
	if a.core == nil || a.core.Ctrl() == nil {
		return nil
	}
	ctrl := a.core.Ctrl()
	raw := []string{ctrl.EmbedURL(), ctrl.WebURL()}
	raw = append(raw, ctrl.WebURLs()...)
	seen := map[string]bool{}
	var out []string
	for _, value := range raw {
		origin := normalizeOrigin(value)
		if origin == "" || seen[origin] {
			continue
		}
		seen[origin] = true
		out = append(out, origin)
	}
	return out
}

// emitEvent 向页面发事件；窗口正在关闭时 Wails 会 panic，这里吞掉——
// 采集收尾不该因为界面已经没了而崩掉整个进程。
func (a *App) emitEvent(name string, data ...interface{}) {
	if a.ctx == nil || a.muteEvents {
		return
	}
	defer func() { _ = recover() }()
	runtime.EventsEmit(a.ctx, name, data...)
}

// StopScreenCapture 停止匹配 id 的采集会话；id 为空时忽略（与音频停止一致）。
func (a *App) StopScreenCapture(id string) {
	if id == "" {
		return
	}
	a.captureStream.finish(id, "")
}

// captureFailureMessage 把 native 侧的错误翻成用户能看懂的一句话。
// Windows Graphics Capture 失败最常见的是权限（E_ACCESSDENIED）：受限令牌、
// 跨完整性级别进程、AppContainer 都会被拦，这时唯一的出路是换回 BitBlt。
func captureFailureMessage(err error) string {
	text := err.Error()
	switch {
	case strings.Contains(text, "E_ACCESSDENIED"):
		return "Windows Graphics Capture 被系统拒绝（权限或进程完整性级别限制），请在捕获设置里把抓取方式改成 BitBlt"
	case strings.Contains(text, "E_INVALIDARG"):
		return "Windows Graphics Capture 无法采集这个窗口，请改用 BitBlt 抓取方式"
	case strings.Contains(text, "unavailable"):
		return "当前系统不支持 Windows Graphics Capture（需要 Windows 10 1809 及以上），请改用 BitBlt"
	default:
		return text
	}
}

// captureErrorMessage 拼一条给页面看的控制消息（JSON），
// 页面收到后直接展示，不再回退系统选择器。
func captureErrorMessage(message string) string {
	payload, err := json.Marshal(map[string]string{
		"type":    "capture-error",
		"message": message,
	})
	if err != nil {
		return ""
	}
	return string(payload)
}

// parseCaptureTarget 把页面传来的 kind/target 解析成采集目标。
func parseCaptureTarget(kind, target string) (screencap.Target, error) {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "screen":
		return screencap.Target{Kind: "screen"}, nil
	case "monitor":
		// screencap 的显示器序号与 Windows 的 \\.\DISPLAY1 一致，从 1 开始。
		index, err := strconv.Atoi(strings.TrimSpace(target))
		if err != nil || index < 1 {
			return screencap.Target{}, errors.New("无效的显示器序号")
		}
		return screencap.Target{Kind: "monitor", Index: index}, nil
	case "window":
		text := strings.TrimSpace(target)
		text = strings.TrimPrefix(strings.TrimPrefix(text, "0x"), "0X")
		handle, err := strconv.ParseUint(text, 16, 64)
		if err != nil || handle == 0 {
			return screencap.Target{}, errors.New("无效的窗口句柄")
		}
		return screencap.Target{Kind: "window", HWND: uintptr(handle)}, nil
	default:
		return screencap.Target{}, errors.New("不支持的画面来源")
	}
}

// newCaptureToken 生成 32 字节随机 token（hex 编码）。
func newCaptureToken() (string, error) {
	buffer := make([]byte, 32)
	if _, err := rand.Read(buffer); err != nil {
		return "", fmt.Errorf("生成采集令牌失败：%w", err)
	}
	return hex.EncodeToString(buffer), nil
}

// captureWebSocketURL 拼出子页面连接用的地址。
func captureWebSocketURL(port int, id, token string) string {
	query := url.Values{}
	query.Set("id", id)
	query.Set("token", token)
	return (&url.URL{
		Scheme:   "ws",
		Host:     net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
		Path:     "/capture",
		RawQuery: query.Encode(),
	}).String()
}
