//go:build windows

package main

// 独立面板窗口的多显示器定位：用 Win32 工作区把窗口贴到前台窗口所在显示器
// 的右下角。Wails v2 的 Screen 信息不含屏幕原点、WindowSetPosition 又按当前
// 显示器工作区偏移计算，多屏/混合 DPI 下容易落到主屏或偏移错误。

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	panelMonitorDefaultToNearest = 2
	panelSWPNoSize               = 0x0001
	panelSWPNoZOrder             = 0x0004
	panelSWPNoActivate           = 0x0010
	panelEdgeMargin              = 48
)

var (
	panelUser32               = windows.NewLazySystemDLL("user32.dll")
	panelProcFindWindowW      = panelUser32.NewProc("FindWindowW")
	panelProcGetForeground    = panelUser32.NewProc("GetForegroundWindow")
	panelProcMonitorFromWin   = panelUser32.NewProc("MonitorFromWindow")
	panelProcGetMonitorInfo   = panelUser32.NewProc("GetMonitorInfoW")
	panelProcGetWindowRect    = panelUser32.NewProc("GetWindowRect")
	panelProcSetWindowPos     = panelUser32.NewProc("SetWindowPos")
)

type panelRect struct {
	Left, Top, Right, Bottom int32
}

type panelMonitorInfo struct {
	Size    uint32
	Monitor panelRect
	Work    panelRect
	Flags   uint32
}

// placePanelBottomRight 成功移动窗口返回 true；任何一步拿不到有效信息返回
// false，由调用方退回 Wails 的默认定位。
func placePanelBottomRight(title string, fallbackWidth, fallbackHeight int) bool {
	titlePtr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return false
	}
	hwnd, _, _ := panelProcFindWindowW.Call(0, uintptr(unsafe.Pointer(titlePtr)))
	if hwnd == 0 {
		return false
	}
	foreground, _, _ := panelProcGetForeground.Call()
	if foreground == 0 {
		foreground = hwnd
	}
	monitor, _, _ := panelProcMonitorFromWin.Call(foreground, panelMonitorDefaultToNearest)
	if monitor == 0 {
		return false
	}
	info := panelMonitorInfo{Size: uint32(unsafe.Sizeof(panelMonitorInfo{}))}
	if ok, _, _ := panelProcGetMonitorInfo.Call(monitor, uintptr(unsafe.Pointer(&info))); ok == 0 {
		return false
	}
	work := info.Work
	width, height := int32(fallbackWidth), int32(fallbackHeight)
	var rect panelRect
	if ok, _, _ := panelProcGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rect))); ok != 0 {
		if w, h := rect.Right-rect.Left, rect.Bottom-rect.Top; w > 0 && h > 0 {
			width, height = w, h
		}
	}
	if work.Right <= work.Left || work.Bottom <= work.Top {
		return false
	}
	x := work.Right - width - panelEdgeMargin
	y := work.Bottom - height - panelEdgeMargin
	if x < work.Left {
		x = work.Left
	}
	if y < work.Top {
		y = work.Top
	}
	ok, _, _ := panelProcSetWindowPos.Call(hwnd, 0, uintptr(x), uintptr(y), 0, 0,
		panelSWPNoSize|panelSWPNoZOrder|panelSWPNoActivate)
	return ok != 0
}
