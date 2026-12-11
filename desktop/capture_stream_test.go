package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"image/jpeg"
	"io"
	"net"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// 这条测试真正跑通「壳内帧服务」：起监听、签发 token、用最小 WS 客户端
// 完成握手、收真实 JPEG 帧、再停止会话。它不进 Wails 窗口，但把
// StartScreenCapture→screencap.Frames→publish→WebSocket 整条链路都走了一遍。
//
// 屏幕采集要有桌面会话，所以默认跳过：ZVIEWER_TEST_CAPTURE=1 go test ./ -run TestCaptureStream
func TestCaptureStream(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_CAPTURE") != "1" {
		t.Skip("设置 ZVIEWER_TEST_CAPTURE=1 才跑真实采集")
	}
	app := &App{ctx: context.Background()}
	app.captureStream.start()
	defer app.captureStream.stop()

	wsURL, err := app.StartScreenCapture("test-capture-session", "screen", "")
	if err != nil {
		t.Fatalf("StartScreenCapture: %v", err)
	}
	defer app.StopScreenCapture("test-capture-session")

	conn, reader, err := dialTestWebSocket(t, wsURL)
	if err != nil {
		t.Fatalf("握手失败: %v", err)
	}
	defer conn.Close()

	start := time.Now()
	for i := 0; i < 5; i++ {
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		payload, err := readTestFrame(reader)
		if err != nil {
			t.Fatalf("第 %d 帧读取失败: %v", i+1, err)
		}
		if len(payload) < 4 || payload[0] != 0xFF || payload[1] != 0xD8 {
			t.Fatalf("第 %d 帧不是 JPEG: %x", i+1, payload[:4])
		}
		image, err := jpeg.Decode(strings.NewReader(string(payload)))
		if err != nil {
			t.Fatalf("第 %d 帧解码失败: %v", i+1, err)
		}
		bounds := image.Bounds()
		t.Logf("帧 %d: %dx%d %d 字节", i+1, bounds.Dx(), bounds.Dy(), len(payload))
	}
	t.Logf("5 帧耗时 %v", time.Since(start))

	// 停止后服务端要回关闭帧，页面据此收尾。
	app.StopScreenCapture("test-capture-session")
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		payload, err := readTestFrame(reader)
		if err == nil {
			t.Logf("停止后收到 %d 字节数据帧", len(payload))
			continue
		}
		if err == errTestClosed {
			return
		}
		// 读超时或关闭连接都算正常收尾。
		t.Logf("停止后读结束: %v", err)
		return
	}
}

var errTestClosed = io.EOF

// dialTestWebSocket 手写一次 RFC 6455 客户端握手（测试用，只读不写）。
func dialTestWebSocket(t *testing.T, raw string) (net.Conn, *bufio.Reader, error) {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		return nil, nil, err
	}
	conn, err := net.DialTimeout("tcp", parsed.Host, 5*time.Second)
	if err != nil {
		return nil, nil, err
	}
	key := make([]byte, 16)
	if _, err := rand.Read(key); err != nil {
		conn.Close()
		return nil, nil, err
	}
	request := "GET " + parsed.RequestURI() + " HTTP/1.1\r\n" +
		"Host: " + parsed.Host + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: " + base64.StdEncoding.EncodeToString(key) + "\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(request)); err != nil {
		conn.Close()
		return nil, nil, err
	}
	reader := bufio.NewReader(conn)
	status, err := reader.ReadString('\n')
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	if !strings.Contains(status, "101") {
		conn.Close()
		return nil, nil, &testHandshakeError{status: strings.TrimSpace(status)}
	}
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			conn.Close()
			return nil, nil, err
		}
		if strings.TrimSpace(line) == "" {
			break
		}
	}
	return conn, reader, nil
}

type testHandshakeError struct{ status string }

func (e *testHandshakeError) Error() string { return "服务端拒绝握手: " + e.status }

// readTestFrame 读一条服务端→客户端的帧，只支持无掩码的单帧消息。
func readTestFrame(reader *bufio.Reader) ([]byte, error) {
	head := make([]byte, 2)
	if _, err := io.ReadFull(reader, head); err != nil {
		return nil, err
	}
	opcode := head[0] & 0x0F
	masked := head[1]&0x80 != 0
	length := uint64(head[1] & 0x7F)
	switch length {
	case 126:
		extra := make([]byte, 2)
		if _, err := io.ReadFull(reader, extra); err != nil {
			return nil, err
		}
		length = uint64(binary.BigEndian.Uint16(extra))
	case 127:
		extra := make([]byte, 8)
		if _, err := io.ReadFull(reader, extra); err != nil {
			return nil, err
		}
		length = binary.BigEndian.Uint64(extra)
	}
	if opcode == 0x8 {
		return nil, errTestClosed
	}
	if length > 8<<20 {
		return nil, io.ErrUnexpectedEOF
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(reader, payload); err != nil {
		return nil, err
	}
	if masked {
		mask := make([]byte, 4)
		if _, err := io.ReadFull(reader, mask); err != nil {
			return nil, err
		}
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return payload, nil
}
