//go:build windows

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procEnumWindows              = windows.NewLazySystemDLL("user32.dll").NewProc("EnumWindows")
	procGetWindowText            = windows.NewLazySystemDLL("user32.dll").NewProc("GetWindowTextW")
	procGetWindowTextLength      = windows.NewLazySystemDLL("user32.dll").NewProc("GetWindowTextLengthW")
	procShareIsWindowVisible     = windows.NewLazySystemDLL("user32.dll").NewProc("IsWindowVisible")
	procShareIsIconic            = windows.NewLazySystemDLL("user32.dll").NewProc("IsIconic")
	procGetWindowThreadProcessId = windows.NewLazySystemDLL("user32.dll").NewProc("GetWindowThreadProcessId")
	procCreateToolhelp32Snapshot = windows.NewLazySystemDLL("kernel32.dll").NewProc("CreateToolhelp32Snapshot")
	procProcess32First           = windows.NewLazySystemDLL("kernel32.dll").NewProc("Process32FirstW")
	procProcess32Next            = windows.NewLazySystemDLL("kernel32.dll").NewProc("Process32NextW")
)

const th32csSnapProcess = 0x00000002

type processEntry32 = windows.ProcessEntry32

// enumerateScreenShareSources 返回可共享窗口与进程关联信息。
func enumerateScreenShareSources() ([]map[string]any, error) {
	var out []map[string]any
	processes := map[uint32]string{}
	// 父 pid 一并带出去：进程环回按「进程树」包含/排除，页面据此把同一棵树里的
	// 子进程折叠成根进程，否则一个浏览器/WebView2 就能占满整份 pid 配额。
	parents := map[uint32]uint32{}
	snapshot, _, callErr := procCreateToolhelp32Snapshot.Call(th32csSnapProcess, 0)
	if snapshot != ^uintptr(0) {
		defer windows.CloseHandle(windows.Handle(snapshot))
		entry := processEntry32{Size: uint32(unsafe.Sizeof(processEntry32{}))}
		ok, _, _ := procProcess32First.Call(snapshot, uintptr(unsafe.Pointer(&entry)))
		for ok != 0 {
			name := windows.UTF16ToString(entry.ExeFile[:])
			processes[entry.ProcessID] = name
			parents[entry.ProcessID] = entry.ParentProcessID
			entry.Size = uint32(unsafe.Sizeof(processEntry32{}))
			ok, _, _ = procProcess32Next.Call(snapshot, uintptr(unsafe.Pointer(&entry)))
		}
	} else if callErr != windows.ERROR_SUCCESS {
		return nil, fmt.Errorf("枚举进程失败：%w", callErr)
	}
	selfPid := windows.GetCurrentProcessId()
	selfName := ""
	if exe, err := os.Executable(); err == nil {
		selfName = filepath.Base(exe)
	}
	if selfName == "" && len(os.Args) > 0 {
		selfName = filepath.Base(os.Args[0])
	}
	callback := syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		visible, _, _ := procShareIsWindowVisible.Call(hwnd)
		if visible == 0 {
			return 1
		}
		// 最小化窗口抓不到任何一帧，列出来只会让人误选。
		if iconic, _, _ := procShareIsIconic.Call(hwnd); iconic != 0 {
			return 1
		}
		length, _, _ := procGetWindowTextLength.Call(hwnd)
		if length == 0 {
			return 1
		}
		buf := make([]uint16, length+1)
		_, _, _ = procGetWindowText.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		title := strings.TrimSpace(windows.UTF16ToString(buf))
		if title == "" {
			return 1
		}
		var pid uint32
		procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if pid == selfPid || isDescendantProcess(pid, selfPid, parents) {
			return 1
		}
		name := processes[pid]
		// 分享自己（壳窗口 / 内嵌 WebView2 及其子进程）只会无限镜像，没有意义。
		// 旧实现写死排除 ZViewerDesktop-share.exe，实际入口已改名，这里改为
		// 当前可执行文件名 + 进程树判断。
		if selfName != "" && strings.EqualFold(name, selfName) {
			return 1
		}
		out = append(out, map[string]any{"id": fmt.Sprintf("%x", hwnd), "title": title, "pid": pid, "ppid": parents[pid], "process": name, "path": imagePath(pid)})
		return 1
	})
	ok, _, _ := procEnumWindows.Call(callback, 0)
	if ok == 0 {
		return nil, errors.New("枚举窗口失败")
	}
	seen := map[uint32]bool{}
	for _, item := range out {
		seen[item["pid"].(uint32)] = true
	}
	for pid, name := range processes {
		if pid != 0 && !seen[pid] {
			out = append(out, map[string]any{"id": "", "title": "", "pid": pid, "ppid": parents[pid], "process": name, "path": imagePath(pid)})
		}
	}
	return out, nil
}

// imagePath 返回进程可执行文件的全路径，拿不到时退回空串。
//
// 页面按「exe 文件」把进程收成程序行：只按 exe 文件名分组，会把安装在不同
// 目录的同名程序（多版本 Chrome、便携版工具）混成同一个选项，排除一个就等于
// 排除了全部。拿不到路径时页面退回按文件名分组，不会因此丢掉这个进程。
func imagePath(pid uint32) string {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(handle)
	buf := make([]uint16, 1024)
	for attempt := 0; attempt < 2; attempt++ {
		size := uint32(len(buf))
		if err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size); err == nil {
			return windows.UTF16ToString(buf[:size])
		}
		// 超长路径：换一块足够大的缓冲区再问一次。
		buf = make([]uint16, 32768)
	}
	return ""
}

// isDescendantProcess 判断 pid 是否在当前进程的进程树里（含多层 WebView2 子进程）。
func isDescendantProcess(pid, root uint32, parents map[uint32]uint32) bool {
	current := pid
	for depth := 0; depth < 64 && current != 0; depth++ {
		parent, ok := parents[current]
		if !ok || parent == current {
			return false
		}
		if parent == root {
			return true
		}
		current = parent
	}
	return false
}
