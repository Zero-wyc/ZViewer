//go:build !windows || !amd64

// Package screencap captures the Windows desktop or a single window as JPEG
// frames for WebRTC screen sharing. Only the Windows amd64 build is functional.
package screencap

import (
	"context"
	"errors"
)

// Target 采集目标。Kind: "screen" 表示整个虚拟桌面；"monitor" 表示第 Index 台显示器（1 起）；
// "window" 表示 HWND 指定的窗口。
type Target struct {
	Kind  string
	Index int
	HWND  uintptr
}

// Options 采集参数。字段为 0 时使用默认值。
type Options struct {
	FPS      int    // 默认 30
	MaxWidth int    // 默认 1920，等比缩放
	Quality  int    // JPEG 质量，默认 70（Raw 为 true 时不使用）
	Method   string // 窗口抓取方式（仅 Windows 有意义）
	Raw      bool   // 为 true 时推未压缩 I420（仅 Windows 实现支持）
	// Logf 接收采集侧诊断（仅 Windows 实现会调用，其它平台永远不回调）。
	Logf func(string)
}

// Screen 一台显示器（供界面列出可选屏幕）。
type Screen struct {
	Index   int    `json:"index"`
	Name    string `json:"name"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Primary bool   `json:"primary"`
}

// Screens 列出显示器。
func Screens() ([]Screen, error) {
	return nil, errors.New("仅支持 Windows amd64")
}

// Frames 持续采集直到 ctx 结束，每帧以完整 JPEG 字节交给 emit；emit 返回错误时立即返回该错误。
// 目标窗口最小化/尺寸为 0 时跳过该帧而不是返回错误。
func Frames(ctx context.Context, target Target, opts Options, emit func(jpeg []byte) error) error {
	return errors.New("仅支持 Windows amd64")
}
