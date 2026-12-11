//go:build windows && amd64

package shareaudio

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	clsidMMDeviceEnumerator                    = "BCDE0395-E52F-467C-8E3D-C4579291692E"
	iidMMDeviceEnumerator                      = "A95664D2-9614-4F35-A746-DE8DB63617E6"
	iidAudioClient                             = "1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"
	iidAudioCaptureClient                      = "C8ADBD64-E71E-48a0-A4DE-185C395CD317"
	iidActivateAudioInterfaceCompletionHandler = "41D949AB-9862-444A-80F6-C261334DA5EB"
	virtualAudioDeviceProcessLoopback          = "VAD\\Process_Loopback"
)
const (
	clsctxInprocServer                  = 1
	coinitMultithreaded                 = 0
	coinitDisableOLE1DDE                = 4
	audclntSharemodeShared              = 0
	audclntStreamflagsLoopback          = 0x00020000
	audclntStreamflagsEventCallback     = 0x00040000
	audclntStreamflagsAutoConvertPCM    = 0x80000000
	audclntStreamflagsSrcDefaultQuality = 0x08000000
	audclntBufferflagsSilent            = 0x2
	eDataFlowRender                     = 0
	eRoleMultimedia                     = 1
	processLoopbackActivation           = 1
	processLoopbackIncludeTree          = 0
	processLoopbackExcludeTree          = 1
)

var (
	ole32                       = windows.NewLazySystemDLL("ole32.dll")
	coInitializeEx              = ole32.NewProc("CoInitializeEx")
	coUninitialize              = ole32.NewProc("CoUninitialize")
	coCreateInstance            = ole32.NewProc("CoCreateInstance")
	activateAudioInterfaceAsync = windows.NewLazySystemDLL("Mmdevapi.dll").NewProc("ActivateAudioInterfaceAsync")
	createEvent                 = windows.NewLazySystemDLL("kernel32.dll").NewProc("CreateEventW")
	waitForSingleObject         = windows.NewLazySystemDLL("kernel32.dll").NewProc("WaitForSingleObject")
	setEvent                    = windows.NewLazySystemDLL("kernel32.dll").NewProc("SetEvent")
	closeHandle                 = windows.NewLazySystemDLL("kernel32.dll").NewProc("CloseHandle")
)

type guid struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

func mustGUID(s string) *guid {
	g, err := windows.GUIDFromString("{" + s + "}")
	if err != nil {
		panic(err)
	}
	return (*guid)(unsafe.Pointer(&g))
}
func guidValue(s string) guid { return *mustGUID(s) }
func failed(hr uintptr) bool  { return int32(hr) < 0 }
func hresult(hr uintptr) error {
	if failed(hr) {
		return fmt.Errorf("HRESULT 0x%08x", uint32(hr))
	}
	return nil
}

func callCOM(obj unsafe.Pointer, slot int, args ...uintptr) uintptr {
	v := *(*uintptr)(obj)
	table := (*[32]uintptr)(unsafe.Pointer(v))
	argv := append([]uintptr{uintptr(obj)}, args...)
	r, _, _ := syscall.SyscallN(table[slot], argv...)
	return r
}

type eventHandler struct {
	vtbl   *eventHandlerVtbl
	refs   int32
	done   chan struct{}
	client uintptr
	err    error
	mu     sync.Mutex
}
type eventHandlerVtbl struct{ queryInterface, addRef, release, activateCompleted uintptr }

var handlerVtbl eventHandlerVtbl

func init() {
	handlerVtbl = eventHandlerVtbl{syscall.NewCallback(handlerQI), syscall.NewCallback(handlerAddRef), syscall.NewCallback(handlerRelease), syscall.NewCallback(handlerComplete)}
}
func handlerQI(this uintptr, iid uintptr, out uintptr) uintptr {
	if out == 0 {
		return 0x80004003
	}
	*(*uintptr)(unsafe.Pointer(out)) = 0
	if iid == 0 {
		return 0x80004003
	}
	g := *(*guid)(unsafe.Pointer(iid))
	if g != guidValue("00000000-0000-0000-C000-000000000046") && g != guidValue("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90") && g != guidValue(iidActivateAudioInterfaceCompletionHandler) {
		return 0x80004002
	}
	*(*uintptr)(unsafe.Pointer(out)) = this
	handlerAddRef(this)
	return 0
}
func handlerAddRef(this uintptr) uintptr {
	h := (*eventHandler)(unsafe.Pointer(this))
	return uintptr(atomicAdd(&h.refs, 1))
}
func handlerRelease(this uintptr) uintptr {
	h := (*eventHandler)(unsafe.Pointer(this))
	return uintptr(atomicAdd(&h.refs, -1))
}
func atomicAdd(p *int32, n int32) int32 { return atomic.AddInt32(p, n) }
func handlerComplete(this, op uintptr) uintptr {
	h := (*eventHandler)(unsafe.Pointer(this))
	var activationHR uint32
	var activated uintptr
	hr := callCOM(unsafe.Pointer(op), 3, uintptr(unsafe.Pointer(&activationHR)), uintptr(unsafe.Pointer(&activated)))
	h.err = hresult(hr)
	if h.err == nil {
		h.err = hresult(uintptr(activationHR))
	}
	h.client = activated
	close(h.done)
	return 0
}

// Capture emits interleaved stereo 48 kHz signed 16-bit PCM chunks; emit receives an owned copy.
// exclude-process 支持多个 pid：单个走原生 exclude 树，多个走系统混音相减（见 subtract_*.go）。
func Capture(ctx context.Context, mode string, pid uint32, pids []uint32, ready func(), emit func([]byte)) error {
	if ctx == nil {
		return errors.New("nil context")
	}
	if emit == nil {
		return errors.New("nil emit callback")
	}
	target := pid
	include := uint32(processLoopbackIncludeTree)
	switch mode {
	case "process":
		// 也可以多选：几个程序的进程树分别采集后相加（见 include_*.go）
		list := collapseTreeRoots(dedupePids(pids))
		if len(list) == 0 && target != 0 {
			list = append(list, target)
		}
		if len(list) == 0 {
			return errors.New("process mode requires PID")
		}
		if len(list) > 1 {
			return captureMultiInclude(ctx, list, ready, emit)
		}
		target = list[0]
		include = processLoopbackIncludeTree
	case "exclude-process":
		list := collapseTreeRoots(dedupePids(pids))
		if len(list) == 0 && target != 0 {
			list = append(list, target)
		}
		if len(list) == 0 {
			return errors.New("exclude-process mode requires at least one PID")
		}
		if len(list) > 1 {
			// 多选：按会话逐个采集未排除的程序再相加（见 sessionmix_*.go）。
			// 系统混音相减做不到——进程环回与系统环回之间没有固定延迟。
			return captureSessionExclude(ctx, list, ready, emit)
		}
		target = list[0]
		include = processLoopbackExcludeTree
	case "exclude-self":
		target = uint32(windows.GetCurrentProcessId())
		include = processLoopbackExcludeTree
	case "system":
		return captureSystem(ctx, ready, emit)
	default:
		return fmt.Errorf("unknown audio capture mode %q", mode)
	}
	return captureProcess(ctx, target, include, ready, emit)
}

// processAlive 判断 PID 是否还活着（OpenProcess + GetExitCodeProcess）。
// collapseTreeRoots 把 pid 列表折叠成进程树根：某个 pid 的祖先也在列表里时，
// 只保留祖先。进程环回本来就是按树包含/排除，子树 pid 再带一遍只会让同一路
// 声音被重复相加（或多开一路采集去相减），顺带把页面上的 pid 配额白白吃掉。
func collapseTreeRoots(list []uint32) []uint32 {
	if len(list) < 2 {
		return list
	}
	parents := snapshotParents()
	if len(parents) == 0 {
		return list
	}
	inList := make(map[uint32]bool, len(list))
	for _, pid := range list {
		inList[pid] = true
	}
	roots := make([]uint32, 0, len(list))
	for _, pid := range list {
		root := true
		current := pid
		// 上限只是防御父 pid 环（快照理论上不会给，但坏数据不该把这里卡死）。
		for depth := 0; depth < 64; depth++ {
			parent, ok := parents[current]
			if !ok || parent == 0 || parent == current {
				break
			}
			if inList[parent] {
				root = false
				break
			}
			current = parent
		}
		if root {
			roots = append(roots, pid)
		}
	}
	if len(roots) == 0 {
		return list
	}
	return roots
}

func snapshotParents() map[uint32]uint32 {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	if err := windows.Process32First(snapshot, &entry); err != nil {
		return nil
	}
	parents := map[uint32]uint32{}
	for {
		parents[entry.ProcessID] = entry.ParentProcessID
		entry.Size = uint32(unsafe.Sizeof(windows.ProcessEntry32{}))
		if err := windows.Process32Next(snapshot, &entry); err != nil {
			break
		}
	}
	return parents
}

// ResolveNames 把「程序」解析成当前活着的 pid。
//
// 程序可以是 exe 文件名（大小写不敏感，可省 .exe），也可以是 exe 全路径。
// 全路径优先：同名程序装在两个目录时（多版本浏览器、便携版工具），按名字
// 解析会把两份都算进排除列表，用户只勾了一个却连另一个也静音了。
// 页面按程序记住选择，开始共享时才在这里换成 pid：进程重启后 pid 会变，
// 直接存 pid 的旧选择过一夜就全失效了。
func ResolveNames(names []string) []uint32 {
	wantExe := make(map[string]bool, len(names)*2)
	wantPath := make(map[string]bool, len(names))
	pathExe := make(map[string]bool, len(names))
	for _, name := range names {
		name = strings.ToLower(strings.TrimSpace(name))
		if name == "" {
			continue
		}
		if strings.ContainsAny(name, "\\/") {
			wantPath[name] = true
			pathExe[filepath.Base(name)] = true
			continue
		}
		wantExe[name] = true
		if !strings.HasSuffix(name, ".exe") {
			wantExe[name+".exe"] = true
		}
	}
	if len(wantExe) == 0 && len(wantPath) == 0 {
		return nil
	}
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	if err := windows.Process32First(snapshot, &entry); err != nil {
		return nil
	}
	var pids []uint32
	for {
		exe := strings.ToLower(windows.UTF16ToString(entry.ExeFile[:]))
		match := wantExe[exe]
		// 只有「这个 exe 有按路径的选择」时才去查全路径，别的进程不必付这个开销。
		if !match && pathExe[exe] {
			match = wantPath[strings.ToLower(processImagePath(entry.ProcessID))]
		}
		if match && processAlive(entry.ProcessID) {
			pids = append(pids, entry.ProcessID)
		}
		entry.Size = uint32(unsafe.Sizeof(windows.ProcessEntry32{}))
		if err := windows.Process32Next(snapshot, &entry); err != nil {
			break
		}
	}
	sort.Slice(pids, func(i, j int) bool { return pids[i] < pids[j] })
	return pids
}

// processImagePath 返回进程可执行文件的全路径，拿不到时返回空串。
func processImagePath(pid uint32) string {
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
		buf = make([]uint16, 32768)
	}
	return ""
}

func processAlive(pid uint32) bool {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(handle)
	var code uint32
	if err := windows.GetExitCodeProcess(handle, &code); err != nil {
		return false
	}
	return code == 259 // STILL_ACTIVE
}

// dedupePids 去重并丢掉 0 与已退出的进程：页面/壳可能同时带 pid 与 pids，
// 重复的只留一份。已退出的 PID 交给进程环回不会报错，而是给出一路幻影音频
// （实测等于把系统声又混进来一次），必须提前过滤。
func dedupePids(pids []uint32) []uint32 {
	if len(pids) == 0 {
		return nil
	}
	seen := make(map[uint32]bool, len(pids))
	list := make([]uint32, 0, len(pids))
	for _, item := range pids {
		if item == 0 || seen[item] || !processAlive(item) {
			continue
		}
		seen[item] = true
		list = append(list, item)
	}
	return list
}

type activationParams struct {
	ActivationType uint32
	Process        struct {
		TargetProcessId     uint32
		ProcessLoopbackMode uint32
	}
}
type propVariant struct {
	vt         uint16
	r1, r2, r3 uint16
	value      uintptr
	extra      uintptr
}

func captureProcess(ctx context.Context, pid, loopMode uint32, ready func(), emit func([]byte)) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE)
	if failed(hr) {
		return hresult(hr)
	}
	defer coUninitialize.Call()
	event, _, _ := createEvent.Call(0, 0, 0, 0)
	if event == 0 {
		return errors.New("CreateEventW failed")
	}
	defer closeHandle.Call(event)
	params := activationParams{ActivationType: processLoopbackActivation}
	params.Process.TargetProcessId = pid
	params.Process.ProcessLoopbackMode = loopMode
	pv := propVariant{vt: 65, value: unsafe.Sizeof(params), extra: uintptr(unsafe.Pointer(&params))}
	var op uintptr
	if err := activateAudioInterfaceAsync.Find(); err != nil {
		return err
	}
	h := &eventHandler{vtbl: &handlerVtbl, refs: 1, done: make(chan struct{})}
	iid := guidValue(iidAudioClient)
	device, err := windows.UTF16PtrFromString(virtualAudioDeviceProcessLoopback)
	if err != nil {
		return err
	}
	hr, _, _ = activateAudioInterfaceAsync.Call(uintptr(unsafe.Pointer(device)), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&pv)), uintptr(unsafe.Pointer(h)), uintptr(unsafe.Pointer(&op)))
	if err = hresult(hr); err != nil {
		return fmt.Errorf("ActivateAudioInterfaceAsync: %w", err)
	}
	defer callCOM(unsafe.Pointer(op), 2)
	<-h.done
	defer runtime.KeepAlive(h)
	runtime.KeepAlive(&params)
	h.mu.Lock()
	client := h.client
	err = h.err
	h.mu.Unlock()
	if err != nil {
		return fmt.Errorf("activation completion: %w", err)
	}
	if client == 0 {
		return errors.New("activation returned nil IAudioClient")
	}
	defer callCOM(unsafe.Pointer(client), 2)
	return runCapture(ctx, client, event, ready, emit, true)
}
func captureSystem(ctx context.Context, ready func(), emit func([]byte)) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE)
	if failed(hr) {
		return hresult(hr)
	}
	defer coUninitialize.Call()
	clsid := guidValue(clsidMMDeviceEnumerator)
	iid := guidValue(iidMMDeviceEnumerator)
	var enumerator uintptr
	hr, _, _ = coCreateInstance.Call(uintptr(unsafe.Pointer(&clsid)), 0, clsctxInprocServer, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&enumerator)))
	if err := hresult(hr); err != nil {
		return err
	}
	defer callCOM(unsafe.Pointer(enumerator), 2)
	// IMMDeviceEnumerator::GetDefaultAudioEndpoint is vtable slot 4.
	var device uintptr
	hr = callCOM(unsafe.Pointer(enumerator), 4, eDataFlowRender, eRoleMultimedia, uintptr(unsafe.Pointer(&device)))
	if err := hresult(hr); err != nil {
		return err
	}
	defer callCOM(unsafe.Pointer(device), 2)
	iid = guidValue(iidAudioClient)
	var client uintptr
	hr = callCOM(unsafe.Pointer(device), 3, uintptr(unsafe.Pointer(&iid)), clsctxInprocServer, 0, uintptr(unsafe.Pointer(&client)))
	if err := hresult(hr); err != nil {
		return err
	}
	defer callCOM(unsafe.Pointer(client), 2)
	event, _, _ := createEvent.Call(0, 0, 0, 0)
	if event == 0 {
		return errors.New("CreateEventW failed")
	}
	defer closeHandle.Call(event)
	return runCapture(ctx, client, event, ready, emit, false)
}
func runCapture(ctx context.Context, client, event uintptr, ready func(), emit func([]byte), process bool) error {
	flags := uintptr(audclntStreamflagsEventCallback | audclntStreamflagsAutoConvertPCM | audclntStreamflagsSrcDefaultQuality)
	flags |= audclntStreamflagsLoopback
	wf := waveFormatEx{FormatTag: 1, Channels: 2, SamplesPerSec: 48000, AvgBytesPerSec: 192000, BlockAlign: 4, BitsPerSample: 16}
	mix := uintptr(unsafe.Pointer(&wf))
	if err := hresult(callCOM(unsafe.Pointer(client), 3, audclntSharemodeShared, flags, 0, 0, mix, 0)); err != nil {
		return fmt.Errorf("IAudioClient.Initialize: %w", err)
	}
	if err := hresult(callCOM(unsafe.Pointer(client), 13, event)); err != nil {
		return fmt.Errorf("SetEventHandle: %w", err)
	}
	iid := guidValue(iidAudioCaptureClient)
	var capture uintptr
	if err := hresult(callCOM(unsafe.Pointer(client), 14, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&capture)))); err != nil {
		return fmt.Errorf("GetService(IAudioCaptureClient): %w", err)
	}
	defer callCOM(unsafe.Pointer(capture), 2)
	if err := hresult(callCOM(unsafe.Pointer(client), 10)); err != nil {
		return fmt.Errorf("IAudioClient.Start: %w", err)
	}
	defer callCOM(unsafe.Pointer(client), 11)
	if ready != nil {
		ready()
	}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		result, _, _ := waitForSingleObject.Call(event, 200)
		if result == uintptr(windows.WAIT_TIMEOUT) {
			continue
		}
		if result != windows.WAIT_OBJECT_0 {
			return errors.New("WASAPI event wait failed")
		}
		for {
			var data uintptr
			var frames, flags uint32
			hr := callCOM(unsafe.Pointer(capture), 3, uintptr(unsafe.Pointer(&data)), uintptr(unsafe.Pointer(&frames)), uintptr(unsafe.Pointer(&flags)), 0, 0)
			if uint32(hr) == 0x08890001 {
				break
			}
			if err := hresult(hr); err != nil {
				return fmt.Errorf("IAudioCaptureClient.GetBuffer: %w", err)
			}
			n := int(frames) * 4
			packet := make([]byte, n)
			if flags&audclntBufferflagsSilent == 0 && n > 0 {
				copy(packet, unsafe.Slice((*byte)(unsafe.Pointer(data)), n))
			}
			hr = callCOM(unsafe.Pointer(capture), 4, uintptr(frames))
			if err := hresult(hr); err != nil {
				return fmt.Errorf("IAudioCaptureClient.ReleaseBuffer: %w", err)
			}
			if len(packet) > 0 {
				emit(packet)
			}
		}
	}
}

type waveFormatEx struct {
	FormatTag, Channels                  uint16
	SamplesPerSec, AvgBytesPerSec        uint32
	BlockAlign, BitsPerSample, ExtraSize uint16
}
