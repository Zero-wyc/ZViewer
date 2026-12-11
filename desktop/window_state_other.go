//go:build !windows || !amd64

package main

// 非 Windows/amd64 没有原生窗口采集，这里只需要让编译通过：
// 采集本身会在 screencap 里报错。
func windowCaptureBlocker(hwnd uintptr) string {
	return ""
}
