package main

import (
	"context"
	"os"
	"strconv"
	"testing"
	"time"
)

// TestCaptureTargets 逐一切换「整个屏幕 / 指定显示器 / 指定窗口」采集，
// 数 3 秒内收到的帧数。窗口与显示器无效时这里会直接空手而归，
// 不必再靠页面表现去猜。窗口句柄由 ZVIEWER_TEST_HWND 传（十六进制）。
func TestCaptureTargets(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_TARGETS") != "1" {
		t.Skip("设置 ZVIEWER_TEST_TARGETS=1 才跑真实采集")
	}
	targets := []struct {
		kind   string
		target string
	}{
		{"screen", ""},
		{"monitor", "1"},
	}
	if hwnd := os.Getenv("ZVIEWER_TEST_HWND"); hwnd != "" {
		if _, err := strconv.ParseUint(hwnd, 16, 64); err != nil {
			t.Fatalf("ZVIEWER_TEST_HWND 不是十六进制句柄: %v", err)
		}
		targets = append(targets, struct {
			kind   string
			target string
		}{"window", hwnd})
	}

	app := &App{ctx: context.Background(), muteEvents: true}
	app.captureStream.start()
	defer app.captureStream.stop()

	for i, tc := range targets {
		id := "test-target-" + strconv.Itoa(i) + "-" + tc.kind
		raw, err := app.StartScreenCaptureWithOptions(id, tc.kind, tc.target, CaptureOptions{FPS: 30, MaxWidth: 1280, Quality: 70})
		if err != nil {
			t.Errorf("%s/%q 启动失败: %v", tc.kind, tc.target, err)
			continue
		}
		conn, reader, err := dialTestWebSocket(t, raw)
		if err != nil {
			t.Errorf("%s/%q 连接失败: %v", tc.kind, tc.target, err)
			app.StopScreenCapture(id)
			continue
		}
		deadline := time.Now().Add(3 * time.Second)
		frames := 0
		var lastLen int
		for time.Now().Before(deadline) {
			_ = conn.SetReadDeadline(time.Now().Add(1500 * time.Millisecond))
			payload, err := readTestFrame(reader)
			if err != nil {
				break
			}
			frames++
			lastLen = len(payload)
		}
		t.Logf("%s target=%q frames=%d lastBytes=%d", tc.kind, tc.target, frames, lastLen)
		if frames == 0 {
			t.Errorf("%s/%q 3 秒内没有收到任何帧", tc.kind, tc.target)
		}
		_ = conn.Close()
		app.StopScreenCapture(id)
		time.Sleep(300 * time.Millisecond)
	}
}
