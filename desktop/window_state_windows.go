//go:build windows && amd64

package main

// 采集前的窗口状态检查。
//
// 抓屏走的是 PrintWindow / BitBlt：最小化的窗口没有可读的客户区，
// screencap.grabWindow 只能一直跳帧——结果是页面等 10 秒、黑屏、再回退
// 系统选择器。与其静默失败，不如在开始采集前就把原因说清楚。

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	winStateUser32          = windows.NewLazySystemDLL("user32.dll")
	procWinStateIsWindow    = winStateUser32.NewProc("IsWindow")
	procWinStateIsIconic    = winStateUser32.NewProc("IsIconic")
	procWinStateGetWindowRc = winStateUser32.NewProc("GetWindowRect")
)

type winStateRect struct {
	Left, Top, Right, Bottom int32
}

// windowCaptureBlocker 返回「这个窗口现在采不到画面」的原因；能采就返回空串。
func windowCaptureBlocker(hwnd uintptr) string {
	if hwnd == 0 {
		return "无效的窗口句柄"
	}
	if ok, _, _ := procWinStateIsWindow.Call(hwnd); ok == 0 {
		return "该窗口已经关闭，请刷新后重新选择"
	}
	if iconic, _, _ := procWinStateIsIconic.Call(hwnd); iconic != 0 {
		return "该窗口已最小化，Windows 拿不到最小化窗口的画面，请还原窗口后再共享"
	}
	var rect winStateRect
	if ok, _, _ := procWinStateGetWindowRc.Call(hwnd, uintptr(unsafe.Pointer(&rect))); ok != 0 {
		if rect.Right-rect.Left <= 0 || rect.Bottom-rect.Top <= 0 {
			return "该窗口当前没有可见画面，请还原窗口后再共享"
		}
	}
	return ""
}
