//go:build windows && amd64

// Package screencap captures the Windows desktop or a single window as JPEG
// frames for WebRTC screen sharing.
//
// It is pure Go: user32/gdi32/dwmapi are reached through
// golang.org/x/sys/windows lazy procedures, so no cgo is required. The
// process DPI awareness is never touched here; pixels are captured exactly as
// the (already DPI-aware) host process sees them.
package screencap

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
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
	Method   string // 窗口抓取方式：bitblt（默认）/ wgc / auto，只对 window 目标生效
	// Raw 为 true 时不做 JPEG 编码，直接推未压缩的 I420（帧头 + YUV 平面）。
	// 本机回环链路上这比 JPEG 便宜一个数量级：省掉壳侧编码和页面侧解码。
	Raw bool
	// Logf 接收采集侧的诊断（GPU 通路翻转、桌面复制丢失、退避与恢复）。
	// 这些事件以前完全静默：两条通路都是同样的帧率和帧大小，只有 CPU 占用
	// 从 0.15 核跳到 0.7 核，日志里一个字都没有。宿主把它接到 ShareDiag。
	Logf func(string)
}

// logf 打一条诊断日志；宿主没接线时什么都不做。
func (o Options) logf(format string, args ...interface{}) {
	if o.Logf == nil {
		return
	}
	o.Logf(fmt.Sprintf(format, args...))
}

// 窗口抓取方式。BitBlt 是 PrintWindow + BitBlt 的老路子，兼容性最好但看不到
// DirectComposition 渲染的窗口（Chrome、网易云这类会抓到全黑）；wgc 换成
// Windows.Graphics.Capture，能抓到那些窗口但要求 Win10 1809+ 且不被权限拦住；
// auto 先试 wgc、失败当帧落回 BitBlt。
const (
	MethodBitBlt = "bitblt"
	MethodWGC    = "wgc"
	MethodAuto   = "auto"
)

// Screen 一台显示器（供界面列出可选屏幕）。
type Screen struct {
	Index   int    `json:"index"`
	Name    string `json:"name"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Primary bool   `json:"primary"`
}

const (
	srcCopy = 0x00CC0020
	// captureBlt 只留给 perfprobe 基准测试对比用，抓帧路径绝对不要带它：
	// CAPTUREBLT 要求 DWM 把桌面上的分层窗口一起合成进结果，为此它每次都要
	// 把硬件光标隐藏、抓完再恢复（Raymond Chen 讲过的「光标消失」机制）。
	// 采集跑 30~60fps 时，这个隐藏/恢复就变成用户看到的「鼠标全屏闪」，
	// 同时让 DWM 每次多做一遍合成、拖慢鼠标。ffmpeg 的 gdigrab 也因为同一
	// 原因把 CAPTUREBLT 做成可选且默认关闭。Win8+ 一直是 DWM 合成，普通
	// BitBlt 读到的已经是合成后的画面，分层窗口也在其中。
	captureBlt = 0x40000000
	blackness  = 0x00000042

	biRGB = 0

	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79

	monitorInfoFPrimary      = 0x00000001
	dwmwaExtendedFrameBounds = 9
	pwRenderFullContent      = 2

	defaultFPS      = 30
	defaultMaxWidth = 1920
	defaultQuality  = 70
)

var (
	user32 = windows.NewLazySystemDLL("user32.dll")
	gdi32  = windows.NewLazySystemDLL("gdi32.dll")
	dwmapi = windows.NewLazySystemDLL("dwmapi.dll")

	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procSetThreadPriority = kernel32.NewProc("SetThreadPriority")

	procEnumDisplayMonitors = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW     = user32.NewProc("GetMonitorInfoW")
	procGetDC               = user32.NewProc("GetDC")
	procReleaseDC           = user32.NewProc("ReleaseDC")
	procGetSystemMetrics    = user32.NewProc("GetSystemMetrics")
	procPrintWindow         = user32.NewProc("PrintWindow")
	procGetWindowDC         = user32.NewProc("GetWindowDC")
	procGetWindowRect       = user32.NewProc("GetWindowRect")
	procIsIconic            = user32.NewProc("IsIconic")
	procIsWindow            = user32.NewProc("IsWindow")

	// threadPriorityBelowNormal 是 THREAD_PRIORITY_BELOW_NORMAL（-1）。
	threadPriorityBelowNormal = -1

	procCreateCompatibleDC     = gdi32.NewProc("CreateCompatibleDC")
	procCreateCompatibleBitmap = gdi32.NewProc("CreateCompatibleBitmap")
	procSelectObject           = gdi32.NewProc("SelectObject")
	procDeleteObject           = gdi32.NewProc("DeleteObject")
	procDeleteDC               = gdi32.NewProc("DeleteDC")
	procBitBlt                 = gdi32.NewProc("BitBlt")
	procGetDIBits              = gdi32.NewProc("GetDIBits")
	procCreateDIBSection       = gdi32.NewProc("CreateDIBSection")
	procPatBlt                 = gdi32.NewProc("PatBlt")
	procCreateDCW              = gdi32.NewProc("CreateDCW")

	procDwmGetWindowAttribute = dwmapi.NewProc("DwmGetWindowAttribute")

	// displayDriver is the driver name CreateDC needs for a display device.
	displayDriver, _ = windows.UTF16PtrFromString("DISPLAY")
)

type rect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

func (r rect) width() int32  { return r.Right - r.Left }
func (r rect) height() int32 { return r.Bottom - r.Top }

type monitorInfoEx struct {
	cbSize    uint32
	rcMonitor rect
	rcWork    rect
	dwFlags   uint32
	szDevice  [32]uint16
}

type bitmapInfoHeader struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

type bitmapInfo struct {
	Header bitmapInfoHeader
	Colors [1]uint32
}

type monitor struct {
	name    string // display name without the "\\.\\" prefix, e.g. "DISPLAY1"
	device  string // raw GDI device name, e.g. "\\.\\DISPLAY1"
	bounds  rect
	primary bool
}

// errFrameSkipped marks a frame that cannot be captured right now (minimised
// window, zero-sized window, ...). Frames drops such a frame and keeps going.
var errFrameSkipped = errors.New("screencap: frame skipped")

var (
	// enumCallMu serialises whole enumerations; enumSinkMu guards the shared
	// sink the callback appends to.
	enumCallMu sync.Mutex
	enumSinkMu sync.Mutex
	enumSink   []monitor
)

// monitorEnumProc must be created once: syscall callbacks are never freed.
var monitorEnumProc = syscall.NewCallback(monitorEnumCallback)

func monitorEnumCallback(hmon, hdc, lprc, lparam uintptr) uintptr {
	var info monitorInfoEx
	info.cbSize = uint32(unsafe.Sizeof(info))
	if r, _, _ := procGetMonitorInfoW.Call(hmon, uintptr(unsafe.Pointer(&info))); r == 0 {
		return 1 // skip this monitor, keep enumerating
	}
	device := windows.UTF16ToString(info.szDevice[:])
	name := strings.TrimPrefix(device, `\\.\`)
	enumSinkMu.Lock()
	enumSink = append(enumSink, monitor{
		name:    name,
		device:  device,
		bounds:  info.rcMonitor,
		primary: info.dwFlags&monitorInfoFPrimary != 0,
	})
	enumSinkMu.Unlock()
	return 1
}

func enumerateMonitors() ([]monitor, error) {
	enumCallMu.Lock()
	defer enumCallMu.Unlock()

	enumSinkMu.Lock()
	enumSink = nil
	enumSinkMu.Unlock()

	if r, _, err := procEnumDisplayMonitors.Call(0, 0, monitorEnumProc, 0); r == 0 {
		return nil, callError("EnumDisplayMonitors", err)
	}

	enumSinkMu.Lock()
	found := append([]monitor(nil), enumSink...)
	enumSink = nil
	enumSinkMu.Unlock()

	if len(found) == 0 {
		return nil, errors.New("screencap: EnumDisplayMonitors reported no monitors")
	}
	// Index follows the Windows display numbers (\.DISPLAY1, DISPLAY2, ...)
	// so the list stays stable and matches the per-monitor capture below.
	sort.SliceStable(found, func(i, j int) bool {
		ni, nj := displayNumber(found[i].name), displayNumber(found[j].name)
		if ni != nj {
			return ni < nj
		}
		return found[i].name < found[j].name
	})
	return found, nil
}

// displayNumber returns the trailing number of a GDI device name.
func displayNumber(name string) int {
	i := len(name)
	for i > 0 && name[i-1] >= '0' && name[i-1] <= '9' {
		i--
	}
	if i == len(name) {
		return 0
	}
	n, err := strconv.Atoi(name[i:])
	if err != nil {
		return 0
	}
	return n
}

// Screens 列出显示器。
func Screens() ([]Screen, error) {
	monitors, err := enumerateMonitors()
	if err != nil {
		return nil, err
	}
	screens := make([]Screen, 0, len(monitors))
	for i, m := range monitors {
		screens = append(screens, Screen{
			Index:   i + 1,
			Name:    m.name,
			Width:   int(m.bounds.width()),
			Height:  int(m.bounds.height()),
			Primary: m.primary,
		})
	}
	return screens, nil
}

// Frames 持续采集直到 ctx 结束，每帧以完整 JPEG 字节交给 emit；emit 返回错误时立即返回该错误。
// 目标窗口最小化/尺寸为 0 时跳过该帧而不是返回错误。
// Frames 以 opts.FPS 为目标节奏采集画面，把 JPEG 帧交给 emit。
//
// 采集必须固定在一个 OS 线程上（GDI 设备上下文是线程亲和的），而 JPEG 编码
// 是纯 CPU 工作，所以两者拆成流水线：采集线程只负责抓屏 + 缩放，编码交给
// 若干 worker 并行处理。1080p 单帧 JPEG 约 30-55ms，串行编码正是帧率卡在
// 十几帧的原因；并行后编码不再是瓶颈，帧率由抓屏速度决定。
//
// 编码落后时直接丢帧而不是排队：实时画面的价值在“最新”，积压只会让延迟
// 越来越大。emit 始终只由一个 goroutine 调用，且序号单调递增。
func Frames(ctx context.Context, target Target, opts Options, emit func(jpeg []byte) error) error {
	if ctx == nil {
		return errors.New("screencap: nil context")
	}
	if emit == nil {
		return errors.New("screencap: nil emit callback")
	}
	opts = opts.normalized()

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	c, err := newCapturer(target)
	if err == nil {
		c.method = opts.Method
	}
	if err != nil {
		return err
	}

	jobs := make(chan frameJob, frameJobQueue)
	results := make(chan frameResult, frameResultQueue)
	free := make(chan *image.RGBA, framePoolSize)

	workers := encodeWorkers()
	var lastJPEG jpegCache
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func() {
			defer wg.Done()
			// 编码 worker 同样压到 BELOW_NORMAL：它是最能吃满 CPU 的一环，
			// 一帧都不能少地抢时间片只会让前台掉帧、鼠标发飘。
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			lowerCurrentThreadPriority()
			for {
				var job frameJob
				select {
				case <-runCtx.Done():
					return
				case job = <-jobs:
				}
				if job.repeat {
					// 桌面没变化：像素和上一帧完全一样，直接复用上一份 JPEG，
					// 静态画面下编码开销几乎为零。
					if cached := lastJPEG.get(); cached != nil {
						putFrame(free, job.img)
						select {
						case results <- frameResult{seq: job.seq, jpeg: cached}:
						case <-runCtx.Done():
							return
						}
						continue
					}
				}
				data, encErr := encodeFrame(job.img, opts)
				putFrame(free, job.img)
				if encErr != nil {
					// 编码失败只可能是内部错误；丢掉这一帧，继续跑。
					continue
				}
				lastJPEG.set(data)
				select {
				case results <- frameResult{seq: job.seq, jpeg: data}:
				case <-runCtx.Done():
					return
				}
			}
		}()
	}

	captureErr := make(chan error, 1)
	go func() {
		captureErr <- captureFrames(runCtx, c, opts, jobs, free, emit)
	}()

	var (
		lastSeq uint64
		cause   error
	)
loop:
	for {
		select {
		case res := <-results:
			latest := drainLatest(results, res)
			if latest.seq <= lastSeq {
				continue
			}
			lastSeq = latest.seq
			if err := emit(latest.jpeg); err != nil {
				cause = err
				break loop
			}
		case err := <-captureErr:
			if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
				cause = err
			} else {
				cause = runCtx.Err()
			}
			break loop
		case <-runCtx.Done():
			cause = runCtx.Err()
			break loop
		}
	}
	cancel()
	wg.Wait()
	return cause
}

// frameJob 是一帧待编码的原始像素。img 的所有权在采集线程交出去之后归编码
// worker，worker 编完再放回 free 池。
type frameJob struct {
	seq uint64
	img *image.RGBA
	// repeat 表示这一帧和上一帧像素完全相同（DXGI 静态桌面重发），
	// 编码 worker 可以直接复用上一份 JPEG。
	repeat bool
}

// jpegCache 保存最近一帧的 JPEG，供 repeat 帧直接复用。多 worker 并发读写，
// 用互斥锁保护；返回的切片只读，可以安全地和 emit 共享。
type jpegCache struct {
	mu   sync.Mutex
	data []byte
}

func (c *jpegCache) get() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.data
}

func (c *jpegCache) set(data []byte) {
	c.mu.Lock()
	c.data = data
	c.mu.Unlock()
}

type frameResult struct {
	seq  uint64
	jpeg []byte
}

const (
	// repeatInterval 是「桌面没变化时重发上一帧」的最小间隔：静止画面 20fps
	// 足以让观众端保持画面（像素完全一样，看不出差别），编码与传输开销降到 1/3。
	repeatInterval   = 50 * time.Millisecond
	frameJobQueue    = 2 // 采集与编码之间的缓冲帧数
	frameResultQueue = 8 // 编码完成但尚未发出的帧
	framePoolSize    = 8 // 复用的像素缓冲数量

	// GPU 通路失败后的重试节奏：先快后慢，一直试到采集结束。
	// 第一次失败多半是瞬时的（WGC 首帧还没到、窗口刚被切走、视频处理器
	// 刚建好），半秒后再试；之后 2s、8s、30s 封顶。以前这里是一次失败
	// 整场作废，于是「机器明明支持 GPU」的实例跑一两分钟就悄悄掉到 CPU
	// 通路：帧率、帧大小都看不出变化，只有 shell CPU 从 0.15 核涨到 0.7 核。
	gpuRetryFirst = 500 * time.Millisecond
	gpuRetryMax   = 30 * time.Second
)

// nextGPURetryDelay 给出 GPU 通路下一次重试前的等待时间：0 → 500ms → 1s →
// 2s → 4s … 30s 封顶。单独拎成函数是为了能直接测这条退避曲线。
func nextGPURetryDelay(current time.Duration) time.Duration {
	if current <= 0 {
		return gpuRetryFirst
	}
	if next := current * 2; next < gpuRetryMax {
		return next
	}
	return gpuRetryMax
}

// encodeWorkers 取 CPU 数的四分之一（2..4 个）。再多并不能提高帧率——瓶颈
// 会落到抓屏，而额外的 goroutine 只会和采集抢内存带宽。
func encodeWorkers() int {
	n := runtime.GOMAXPROCS(0) / 4
	if n < 2 {
		n = 2
	}
	if n > 4 {
		n = 4
	}
	return n
}

// lowerCurrentThreadPriority 把当前 OS 线程降到 BELOW_NORMAL。
//
// 采集/编码是后台活：整机就绪的代价是用户在前台打游戏、划鼠标时被它抢走时间片。
// 降到 BELOW_NORMAL 之后，系统的调度优先保证前台应用与 DWM（鼠标光标由 DWM 合成），
// 采集这边只会用到别人剩下的时间片——需求帧率靠「丢帧而不是排队」自然保住。
// 调用前必须 runtime.LockOSThread，否则改到的是别的 goroutine 的线程。
func lowerCurrentThreadPriority() {
	thread, err := windows.GetCurrentThread()
	if err != nil {
		return
	}
	// x/sys/windows 没有包 SetThreadPriority，按本包既有做法走 LazyProc。
	_, _, _ = procSetThreadPriority.Call(uintptr(thread), uintptr(threadPriorityBelowNormal))
}

// drainLatest 取走队列里已完成的帧，只保留序号最大的一个，避免 emit 落后时
// 把过期画面依次发出去造成延迟堆积。
func drainLatest(results <-chan frameResult, first frameResult) frameResult {
	latest := first
	for {
		select {
		case nxt := <-results:
			if nxt.seq > latest.seq {
				latest = nxt
			}
		default:
			return latest
		}
	}
}

func takeFrame(free chan *image.RGBA, w, h int) *image.RGBA {
	if w <= 0 || h <= 0 {
		return nil
	}
	for {
		select {
		case buf := <-free:
			if buf.Bounds().Dx() == w && buf.Bounds().Dy() == h {
				return buf
			}
			// 分辨率换了（用户改了档位或换了采集目标），旧尺寸的缓冲没用了。
		default:
			return image.NewRGBA(image.Rect(0, 0, w, h))
		}
	}
}

func putFrame(free chan *image.RGBA, buf *image.RGBA) {
	if buf == nil {
		return
	}
	select {
	case free <- buf:
	default:
	}
}

// captureFrames 是流水线的生产者：抓屏、缩放、把像素拷进缓冲后交给编码端。
// 它必须独占一个 OS 线程，因为 grab 里用到的位图/DC 是线程亲和的。
//
// 两条路：GPU 通路（Raw + DXGI/WGC/BitBlt-DIB）直接把 BGRA 转成 NV12 交给
// emit，编码 worker 完全不参与；CPU 通路就是原来的 RGBA + 编码队列。GPU 通路
// 失败只让它退避一会儿，期间用 CPU 通路顶上，随后自动重试（见 gpuRetryFirst）：
// 以前一次失败就整场作废，于是「机器明明支持 GPU」的实例跑一两分钟就悄悄掉到
// CPU 通路，CPU 从 0.15 核涨到 0.7 核而日志里一个字都没有。
func captureFrames(ctx context.Context, c *capturer, opts Options, jobs chan<- frameJob, free chan *image.RGBA, emit func([]byte) error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	lowerCurrentThreadPriority()

	// DXGI 必须和创建它的线程同一个 OS 线程使用（D3D11 立即上下文有线程亲和），
	// 所以复制器在这里打开，而不是 newCapturer 里。
	var dup *duplicator
	if c.dupIndex > 0 {
		if d, err := newDuplicator(c.dupIndex); err == nil {
			dup = d
			defer dup.close()
		}
	}
	// The WGC session (window targets only) is COM the same way the duplicator
	// is: it is opened, used and closed on this pinned thread.
	if c.hwnd != 0 {
		defer c.closeWGC()
	}
	// DIB 区、转换器和 BitBlt 通路的 D3D11 设备都在这个线程上建，也只能在这个
	// 线程上释放（GDI 对象与 D3D11 立即上下文都是线程亲和的）。
	defer c.closeWindowGPU()

	interval := time.Second / time.Duration(opts.FPS)
	if interval < time.Millisecond {
		interval = time.Millisecond
	}
	// 按绝对时间表推进：抓屏耗时不能叠加到周期上，否则 60fps 档位永远够不着。
	next := time.Now()
	var seq uint64
	// 静态画面重发的节流：桌面没变化时不再按目标帧率重发同一帧。
	// 页面侧每收到一帧都要过一遍 WebRTC 编码，60fps 重发完全静止的画面
	// 等于让编码器一直空转（共享时鼠标发飘的一大来源）。
	var lastEmit time.Time
	// gpu 表示这条链路还在走 GPU 色彩转换（NV12 负载）：整屏/显示器靠 DXGI，
	// 窗口靠 WGC，BitBlt 窗口靠「DIB 区 + UpdateSubresource 上传」。失败只让
	// 这条通路歇一会儿（gpuRetryAt），不再整场作废——见 gpuRetryFirst。
	gpu := opts.Raw && (dup != nil || c.hwnd != 0)
	// lastPayload 指向转换器复用的缓冲；桌面没变化时原样重发，不再转换。
	var lastPayload []byte
	// GPU 通路的退避状态：失败次数、下次可以再试的时刻、当前的退避间隔。
	var (
		gpuFails      int
		gpuRetryAt    time.Time
		gpuRetryDelay time.Duration
	)
	// gpuFailed 记一次 GPU 通路失败并安排重试。
	//
	// WGC 自己的状态机攒够 wgcMaxFailures 次会把整条路标成 disabled（整场
	// 不再尝试），这里同步 rearm 一下，否则「退避后重试」每次只会立刻拿到
	// 同一个错误，重试等于没做。
	gpuFailed := func(err error) {
		gpuFails++
		gpuRetryDelay = nextGPURetryDelay(gpuRetryDelay)
		gpuRetryAt = time.Now().Add(gpuRetryDelay)
		// 负载缓冲属于转换器，通路换了就得让重发逻辑别再指着旧缓冲。
		lastPayload = nil
		if c.wgc != nil {
			c.wgc.rearm()
		}
		// 窗口 BitBlt 通路的转换器和 D3D11 设备是粘性状态（一次失败就一直
		// 失败），重试前一起扔掉，下一帧会重新建。
		if c.hwnd != 0 {
			c.closeWindowGPU()
			c.gpu.reset()
		}
		opts.logf("gpu path failed: %v (using cpu for %v, attempt %d)", err, gpuRetryDelay, gpuFails)
	}

	// grabFrame 抓一帧，并处理两条通路的退让：GPU 转换不可用→CPU 通路，
	// DXGI 设备丢失→GDI，窗口的 WGC 通路失败→CPU 抓取。
	grabFrame := func() (*image.RGBA, []byte, error) {
		for attempt := 0; ; attempt++ {
			// 退避期内只走 CPU 通路；到点了就再试一次 GPU，成功就回到 NV12。
			useGPU := gpu && !time.Now().Before(gpuRetryAt)
			var (
				img     *image.RGBA
				payload []byte
				err     error
			)
			if useGPU {
				payload, err = c.capturePayload(ctx, dup, opts.MaxWidth)
			} else if dup != nil {
				img, err = dup.grab(ctx)
			} else {
				img, err = c.grab()
			}
			if useGPU && err == nil {
				if gpuFails > 0 {
					opts.logf("gpu path recovered (nv12) after %d failure(s)", gpuFails)
				}
				gpuFails, gpuRetryDelay, gpuRetryAt = 0, 0, time.Time{}
			}
			if err == nil || errors.Is(err, errFrameSkipped) || attempt >= 2 {
				return img, payload, err
			}
			switch {
			case errors.Is(err, errWGCUnavailable):
				// WGC 在这台机器上根本不可用（系统太老、权限被拦）：重试没有
				// 意义，这一场剩下的帧都走 CPU。
				gpu = false
				lastPayload = nil
				opts.logf("gpu path unavailable: %v (using cpu for the rest of this capture)", err)
			case errors.Is(err, errGPUFallback), useGPU:
				// GPU 转换这一帧失败了：退避后重试，期间用 CPU 通路顶上。
				gpuFailed(err)
			case dup != nil:
				// 桌面复制整场不可用了（设备丢失、被别的程序独占）：退回 GDI。
				dup.close()
				dup = nil
				gpu = false
				lastPayload = nil
				opts.logf("dxgi duplication lost: %v (using gdi for the rest of this capture)", err)
			default:
				return img, payload, err
			}
		}
	}

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		img, payload, err := grabFrame()
		switch {
		case err != nil && errors.Is(err, errFrameSkipped):
			// 桌面没变化时 DXGI 不产出新帧（最小化窗口同理）：重发上一帧，
			// 否则观众端会以为画面停了。重发按 repeatInterval 节流——静止画面
			// 用 20fps 重发就够了，观众端看到的仍是同一张图。
			if time.Since(lastEmit) < repeatInterval {
				break
			}
			if lastPayload != nil {
				// GPU 通路：负载还指着转换器的缓冲，原样再发一次。
				if err := emit(lastPayload); err != nil {
					return err
				}
				lastEmit = time.Now()
				break
			}
			if buf := c.repeatLast(free); buf != nil {
				seq++
				select {
				case jobs <- frameJob{seq: seq, img: buf, repeat: true}:
					lastEmit = time.Now()
				case <-ctx.Done():
					putFrame(free, buf)
					return ctx.Err()
				default:
					putFrame(free, buf)
				}
			}
		case err != nil:
			return err
		case payload != nil:
			// GPU 通路：色彩转换和缩放都已经在 GPU 上做完，直接交给写端。
			if err := emit(payload); err != nil {
				return err
			}
			lastPayload = payload
			lastEmit = time.Now()
		default:
			scaled := c.fit(img, opts.MaxWidth)
			c.rememberLast(scaled)
			buf := takeFrame(free, scaled.Bounds().Dx(), scaled.Bounds().Dy())
			copy(buf.Pix, scaled.Pix)
			seq++
			select {
			case jobs <- frameJob{seq: seq, img: buf}:
				lastEmit = time.Now()
			case <-ctx.Done():
				putFrame(free, buf)
				return ctx.Err()
			default:
				// 编码端还没腾出位置：丢这一帧，别拖慢采集。
				putFrame(free, buf)
			}
		}
		next = next.Add(interval)
		if now := time.Now(); now.After(next) {
			// 落后于计划（抓屏太慢）：从当前时间重新起算，不补帧。
			next = now
			continue
		}
		timer := time.NewTimer(time.Until(next))
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

// rememberLast keeps a copy of the last scaled frame so a paused desktop can be
// replayed. The copy is needed because fit() may hand back the same buffer the
// next grab writes into.
func (c *capturer) rememberLast(scaled *image.RGBA) {
	w, h := scaled.Bounds().Dx(), scaled.Bounds().Dy()
	if w <= 0 || h <= 0 {
		return
	}
	if c.last == nil || c.last.Bounds().Dx() != w || c.last.Bounds().Dy() != h {
		c.last = image.NewRGBA(image.Rect(0, 0, w, h))
	}
	for y := 0; y < h; y++ {
		copy(c.last.Pix[y*c.last.Stride:y*c.last.Stride+w*4], scaled.Pix[y*scaled.Stride:y*scaled.Stride+w*4])
	}
}

// repeatLast copies the remembered frame into a pooled buffer; nil means there
// is nothing to repeat yet (the very first ticks of a static desktop).
func (c *capturer) repeatLast(free chan *image.RGBA) *image.RGBA {
	if c.last == nil {
		return nil
	}
	w, h := c.last.Bounds().Dx(), c.last.Bounds().Dy()
	buf := takeFrame(free, w, h)
	if buf == nil {
		return nil
	}
	for y := 0; y < h; y++ {
		copy(buf.Pix[y*buf.Stride:y*buf.Stride+w*4], c.last.Pix[y*c.last.Stride:y*c.last.Stride+w*4])
	}
	return buf
}

func (o Options) normalized() Options {
	if o.FPS <= 0 {
		o.FPS = defaultFPS
	}
	if o.MaxWidth <= 0 {
		o.MaxWidth = defaultMaxWidth
	}
	if o.Quality <= 0 {
		o.Quality = defaultQuality
	}
	if o.Quality > 100 {
		o.Quality = 100
	}
	switch strings.ToLower(strings.TrimSpace(o.Method)) {
	case MethodWGC:
		o.Method = MethodWGC
	case MethodAuto:
		o.Method = MethodAuto
	default:
		// 默认（以及任何看不懂的值）都是 BitBlt：老版本页面不带这个字段，
		// 行为要跟改造前一模一样。
		o.Method = MethodBitBlt
	}
	return o
}

// capturer owns the reusable pixel buffers; the GDI objects themselves are
// created and destroyed per frame.
type capturer struct {
	region rect
	hwnd   uintptr
	// monitors are blitted one by one into one bitmap, which keeps negative
	// virtual-desktop coordinates and per-monitor sizes working.
	monitors []monitor
	img      *image.RGBA
	scaled   *image.RGBA
	// last is the previous scaled frame, kept so a static desktop (DXGI stops
	// producing frames when nothing changes) can be re-sent at the tick rate
	// instead of stalling the stream.
	last *image.RGBA
	// dupIndex is the 1-based monitor number in enumerateMonitors() order used
	// to open the DXGI duplicator; 0 means this target cannot use DXGI.
	dupIndex int
	// wgc is the Windows.Graphics.Capture fast path for "window" targets, which
	// GDI cannot see through DirectComposition. It is created lazily on the
	// capture goroutine and nil for screen/monitor targets.
	wgc *wgcState
	// method is the window capture path the user picked in 捕获设置.
	method string
	// pwFailUntil / pwFailDelay throttle the PrintWindow attempt for windows it
	// can never render (D3D / DirectComposition), so the fallback does not pay a
	// full-screen PatBlt + GetDIBits every frame for nothing.
	pwFailUntil time.Time
	pwFailDelay time.Duration
	// dib 是窗口采集的落点（BitBlt 只能画进内存），CPU 和 GPU 两条路共用它：
	// GPU 路直接把这块内存上传给视频处理器，CPU 路就地换通道后当 RGBA 用。
	dib dibSurface
	// d3dDevice/d3dContext 只服务 BitBlt 通路的 GPU 色彩转换。桌面复制和 WGC
	// 各自建自己的设备，窗口这条路没有 DXGI 输出可依附，所以单独懒建。
	d3dDevice  uintptr
	d3dContext uintptr
	// gpu 把 BGRA 帧直接转成 NV12（GPU 色彩转换 + 缩放）。建不起来时由调用方
	// 退回 CPU 通路，整场采集只失败一帧。
	gpu gpuConverter
}

func newCapturer(target Target) (*capturer, error) {
	c := &capturer{}
	switch target.Kind {
	case "", "screen":
		r, err := virtualDesktopRect()
		if err != nil {
			return nil, err
		}
		monitors, err := enumerateMonitors()
		if err != nil {
			return nil, err
		}
		c.region = r
		c.monitors = monitors
		// DXGI duplicates one output at a time, so only a single-monitor desktop
		// can take the fast path; a virtual desktop spanning monitors stays GDI.
		if len(monitors) == 1 {
			c.dupIndex = 1
		}
	case "monitor":
		if target.Index < 1 {
			return nil, fmt.Errorf("screencap: monitor index %d must be >= 1", target.Index)
		}
		monitors, err := enumerateMonitors()
		if err != nil {
			return nil, err
		}
		if target.Index > len(monitors) {
			return nil, fmt.Errorf("screencap: monitor index %d out of range (1..%d)", target.Index, len(monitors))
		}
		c.region = monitors[target.Index-1].bounds
		c.monitors = monitors[target.Index-1 : target.Index]
		c.dupIndex = target.Index
	case "window":
		if target.HWND == 0 {
			return nil, errors.New("screencap: window target requires a HWND")
		}
		if r, _, _ := procIsWindow.Call(target.HWND); r == 0 {
			return nil, fmt.Errorf("screencap: invalid window handle 0x%x", target.HWND)
		}
		c.hwnd = target.HWND
	default:
		return nil, fmt.Errorf("screencap: unknown target kind %q", target.Kind)
	}
	return c, nil
}

func virtualDesktopRect() (rect, error) {
	x := int32(getSystemMetrics(smXVirtualScreen))
	y := int32(getSystemMetrics(smYVirtualScreen))
	w := int32(getSystemMetrics(smCXVirtualScreen))
	h := int32(getSystemMetrics(smCYVirtualScreen))
	if w <= 0 || h <= 0 {
		return rect{}, fmt.Errorf("screencap: virtual desktop has no size (%dx%d)", w, h)
	}
	return rect{Left: x, Top: y, Right: x + w, Bottom: y + h}, nil
}

func getSystemMetrics(index int) int {
	r, _, _ := procGetSystemMetrics.Call(uintptr(index))
	return int(int32(r))
}

func (c *capturer) grab() (*image.RGBA, error) {
	if c.hwnd != 0 {
		return c.grabWindow()
	}
	return c.composite()
}

// capturePayload 抓一帧，并让它以 NV12 负载的形式返回：整屏/指定显示器走
// DXGI 桌面复制 + GPU 转换，窗口走 WGC + GPU 转换。errGPUFallback 表示这条路
// 在这台机器/这个目标上走不通，调用方应把这一场剩下的帧交给 CPU 通路。
//
// 返回的切片归转换器所有，只能用到下一次调用为止——写端是同步的，所以直接用
// 它写出去不需要再拷一遍。
func (c *capturer) capturePayload(ctx context.Context, dup *duplicator, maxWidth int) ([]byte, error) {
	if dup != nil {
		return dup.grabPayload(ctx, maxWidth)
	}
	if c.hwnd != 0 {
		return c.grabWindowPayload(maxWidth)
	}
	return nil, fmt.Errorf("%w: 这个采集目标没有 GPU 通路", errGPUFallback)
}

// grabWindowPayload 是 grabWindow 的 GPU 版本。WGC 能直接在 GPU 上拿到窗口
// 纹理；BitBlt 拿不到纹理，但像素落在 DIB 区之后，色彩转换、缩放和 NV12 打包
// 都可以交给视频处理器，只剩一次 BitBlt 和一次显存上传。
func (c *capturer) grabWindowPayload(maxWidth int) ([]byte, error) {
	switch c.method {
	case MethodBitBlt:
		return c.grabBitBltPayload(maxWidth)
	case MethodWGC:
		if c.wgc == nil {
			c.wgc = &wgcState{strict: true}
		}
		return c.wgc.grabPayload(c, maxWidth)
	default:
		if c.wgc == nil {
			c.wgc = &wgcState{}
		}
		return c.wgc.grabPayload(c, maxWidth)
	}
}

// grabBitBltPayload 是 BitBlt 窗口采集的 GPU 通路：GDI 画进 DIB 区，然后
// UpdateSubresource 把这块内存直接写进视频处理器的输入纹理，NV12 输出和缩放
// 都在 GPU 上完成。
//
// 这是让 BitBlt 变便宜的关键——老路径每帧 16ms 里，约 5.7ms 是 GetDIBits +
// swapBGRA 的回读，约 5.7ms 是纯 Go 的 BGRA->I420，约 1.1ms 是两次整帧拷贝；
// 现在只剩一次 BitBlt（约 1.4ms）和一次上传（约 0.6ms）。
func (c *capturer) grabBitBltPayload(maxWidth int) ([]byte, error) {
	img, err := c.windowDIBFrame()
	if err != nil {
		return nil, err
	}
	device, context, err := c.windowDevice()
	if err != nil {
		return nil, fmt.Errorf("%w: %v", errGPUFallback, err)
	}
	bounds := img.Bounds()
	// 像素已经是 BGRA，正是视频处理器要的输入格式：这里不做 swapBGRA。
	return c.gpu.convertDIB(device, context, unsafe.Pointer(&img.Pix[0]), bounds.Dx(), bounds.Dy(), maxWidth)
}

// windowDevice 懒建 BitBlt 通路自己的 D3D11 设备。桌面复制和 WGC 各有自己的
// 设备，窗口 BitBlt 这条路没有 DXGI 输出可依附，所以按默认适配器建一个。
func (c *capturer) windowDevice() (device, context uintptr, err error) {
	if c.d3dDevice != 0 && c.d3dContext != 0 {
		return c.d3dDevice, c.d3dContext, nil
	}
	device, context, err = dxgiCreateDevice(0)
	if err != nil {
		return 0, 0, err
	}
	c.d3dDevice, c.d3dContext = device, context
	return device, context, nil
}

// closeWindowGPU 释放窗口通的 GPU 一侧：转换器、设备、DIB 区。必须跑在采集
// goroutine 上（GDI 对象与 D3D11 立即上下文都是线程亲和的）。
func (c *capturer) closeWindowGPU() {
	c.gpu.close()
	if c.d3dContext != 0 {
		dxRelease(c.d3dContext)
		c.d3dContext = 0
	}
	if c.d3dDevice != 0 {
		dxRelease(c.d3dDevice)
		c.d3dDevice = 0
	}
	c.dib.release()
}

// composite blits every monitor into one bitmap anchored at c.region.
// Going through each display's own DC (CreateDC) instead of GetDC(NULL) is what
// makes negative virtual-desktop coordinates and mixed per-monitor sizes work:
// a screen DC blit fails for anything left of/above the primary monitor.
func (c *capturer) composite() (*image.RGBA, error) {
	origin := c.region
	w, h := origin.width(), origin.height()
	if w <= 0 || h <= 0 {
		return nil, errFrameSkipped
	}
	// A screen DC is only needed for the compatible DC/bitmap format.
	screenDC, _, err := procGetDC.Call(0)
	if screenDC == 0 {
		return nil, callError("GetDC(NULL)", err)
	}
	defer procReleaseDC.Call(0, screenDC)

	memDC, _, err := procCreateCompatibleDC.Call(screenDC)
	if memDC == 0 {
		return nil, callError("CreateCompatibleDC", err)
	}
	defer procDeleteDC.Call(memDC)
	bmp, _, err := procCreateCompatibleBitmap.Call(screenDC, uintptr(w), uintptr(h))
	if bmp == 0 {
		return nil, callError("CreateCompatibleBitmap", err)
	}
	defer procDeleteObject.Call(bmp)
	old, _, err := procSelectObject.Call(memDC, bmp)
	if old == 0 || old == ^uintptr(0) {
		return nil, callError("SelectObject", err)
	}
	// Clear first: an L-shaped desktop leaves gaps that no monitor covers, and
	// uninitialised bitmap memory would show up as noise in the frame. A single
	// monitor that exactly covers the region leaves no gaps, and skipping the
	// fill saves a full 1080p PatBlt on the common single-screen case.
	if len(c.monitors) != 1 || c.monitors[0].bounds != c.region {
		procPatBlt.Call(memDC, 0, 0, uintptr(w), uintptr(h), blackness)
	}

	painted := 0
	for _, m := range c.monitors {
		// Clip the monitor to the bitmap (it always fits for screen/monitor
		// targets, but a stale enumeration must not corrupt memory).
		dx, dy := m.bounds.Left-origin.Left, m.bounds.Top-origin.Top
		mw, mh := m.bounds.width(), m.bounds.height()
		sx, sy := int32(0), int32(0)
		if dx < 0 {
			sx, mw = -dx, mw+dx
			dx = 0
		}
		if dy < 0 {
			sy, mh = -dy, mh+dy
			dy = 0
		}
		if dx+mw > w {
			mw = w - dx
		}
		if dy+mh > h {
			mh = h - dy
		}
		if mw <= 0 || mh <= 0 {
			continue
		}
		device, err := windows.UTF16PtrFromString(m.device)
		if err != nil {
			continue
		}
		deviceDC, _, _ := procCreateDCW.Call(
			uintptr(unsafe.Pointer(displayDriver)),
			uintptr(unsafe.Pointer(device)),
			0, 0,
		)
		if deviceDC == 0 {
			continue
		}
		// 不要加 CAPTUREBLT：DWM 每次做 CAPTUREBLT 都要把硬件光标藏起来再画回来，
		// 60fps 下就是「鼠标全屏闪」。详见 captureBlt 常量的注释。
		ok, _, _ := procBitBlt.Call(memDC, uintptr(dx), uintptr(dy), uintptr(mw), uintptr(mh), deviceDC, uintptr(sx), uintptr(sy), srcCopy)
		procDeleteDC.Call(deviceDC)
		if ok != 0 {
			painted++
		}
	}
	// GetDIBits requires the bitmap not to be selected into a DC.
	procSelectObject.Call(memDC, old)
	if painted == 0 {
		return nil, errors.New("screencap: BitBlt failed for every monitor")
	}
	return c.readPixels(memDC, bmp, w, h)
}

// grabWindow captures a "window" target: Windows.Graphics.Capture first, GDI
// as the always-working fallback. Doing the selection here keeps the frame
// pipeline in captureFrames untouched.
func (c *capturer) grabWindow() (*image.RGBA, error) {
	switch c.method {
	case MethodBitBlt:
		// 用户显式选了 BitBlt：就不要偷偷用 WGC，行为要可预期。
		return c.grabWindowGDI()
	case MethodWGC:
		// 显式选 WGC：不回退。回退等于把「抓不到画面」变成「抓到黑画面」，
		// 用户更看不出问题在哪；把错误报上去，页面会说清是权限还是系统不支持。
		if c.wgc == nil {
			c.wgc = &wgcState{strict: true}
		}
		return c.wgc.grab(c)
	default:
		if c.wgc == nil {
			c.wgc = &wgcState{}
		}
		return c.wgc.grab(c)
	}
}

// closeWGC tears the capture session down. It must run on the goroutine that
// opened it (the WinRT apartment is per thread), which is why captureFrames
// defers it rather than Frames.
func (c *capturer) closeWGC() {
	if c.wgc != nil {
		c.wgc.close()
		c.wgc = nil
	}
}

// grabWindowGDI is the original PrintWindow/BitBlt implementation, kept as the
// fallback for every target WGC cannot serve and for machines without a usable
// GPU converter. The pixels now land in the reusable DIB section, so this path
// is one paint plus a BGRA->RGBA swap instead of paint + GetDIBits + swap.
func (c *capturer) grabWindowGDI() (*image.RGBA, error) {
	img, err := c.windowDIBFrame()
	if err != nil {
		return nil, err
	}
	swapBGRA(img.Pix)
	return img, nil
}

// windowDIBFrame paints the window into the DIB section and hands back those
// pixels as BGRA — no copy, no swap. The image is the DIB's own memory and is
// only valid until the next call, which is all the pipeline needs: fit/remember
// and the GPU upload both finish within the same tick.
func (c *capturer) windowDIBFrame() (*image.RGBA, error) {
	if r, _, _ := procIsIconic.Call(c.hwnd); r != 0 {
		return nil, errFrameSkipped
	}
	bounds := windowBounds(c.hwnd)
	w, h := bounds.width(), bounds.height()
	if w <= 0 || h <= 0 {
		return nil, errFrameSkipped
	}
	if err := c.dib.ensure(int(w), int(h)); err != nil {
		return nil, err
	}
	if err := c.paintWindow(bounds, w, h); err != nil {
		return nil, err
	}
	return c.dib.image(), nil
}

// paintWindow draws the window into the DIB section: PrintWindow first (it also
// renders occluded windows), then a plain BitBlt of the window DC for the ones
// PrintWindow cannot render. The failed-attempt backoff lives here, so the CPU
// and GPU paths make the same decision about such a window.
func (c *capturer) paintWindow(bounds rect, w, h int32) error {
	hwnd := c.hwnd
	// PrintWindow with PW_RENDERFULLCONTENT works for most windows, including
	// hardware accelerated ones, and does not care about occlusion. Direct3D /
	// DirectComposition windows answer it with a black bitmap every single frame,
	// so after a failure we back off (2s, 4s … 30s) instead of painting a
	// full-screen surface per frame only to discard it.
	if time.Now().After(c.pwFailUntil) {
		// 先涂黑：PrintWindow 什么都没画时能看出来，而不是读到上一帧的残留。
		procPatBlt.Call(c.dib.dc, 0, 0, uintptr(w), uintptr(h), blackness)
		if ok, _, _ := procPrintWindow.Call(hwnd, c.dib.dc, pwRenderFullContent); ok != 0 && !isBlack(c.dib.image()) {
			c.pwFailDelay, c.pwFailUntil = 0, time.Time{}
			return nil
		}
		if c.pwFailDelay == 0 {
			c.pwFailDelay = 2 * time.Second
		} else {
			c.pwFailDelay *= 2
			if c.pwFailDelay > 30*time.Second {
				c.pwFailDelay = 30 * time.Second
			}
		}
		c.pwFailUntil = time.Now().Add(c.pwFailDelay)
	}

	// Fallback: blit the window DC. This only sees on-screen pixels, but it is
	// better than dropping frames for windows PrintWindow cannot render.
	windowDC, _, err := procGetWindowDC.Call(hwnd)
	if windowDC == 0 {
		return callError("GetWindowDC", err)
	}
	defer procReleaseDC.Call(hwnd, windowDC)

	// Window DC coordinates start at GetWindowRect's origin, which includes the
	// invisible DWM border; shift to the visible frame bounds.
	wr := windowRect(hwnd)
	offX, offY := bounds.Left-wr.Left, bounds.Top-wr.Top
	if offX < 0 {
		offX = 0
	}
	if offY < 0 {
		offY = 0
	}
	// 同上：CAPTUREBLT 会让光标隐藏/恢复一次，高帧率下肉眼可见闪烁。
	ok, _, err := procBitBlt.Call(c.dib.dc, 0, 0, uintptr(w), uintptr(h), windowDC, uintptr(offX), uintptr(offY), srcCopy)
	if ok == 0 {
		return callError("BitBlt", err)
	}
	return nil
}

// readPixels pulls the bitmap out as top-down 32bpp BGRA straight into the
// reusable RGBA buffer, then swaps B/R and forces opaque alpha in place.
func (c *capturer) readPixels(dc, bmp uintptr, w, h int32) (*image.RGBA, error) {
	if w <= 0 || h <= 0 {
		return nil, errFrameSkipped
	}
	if c.img == nil || c.img.Bounds().Dx() != int(w) || c.img.Bounds().Dy() != int(h) {
		c.img = image.NewRGBA(image.Rect(0, 0, int(w), int(h)))
	}
	info := bitmapInfo{Header: bitmapInfoHeader{
		Size:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		Width:       w,
		Height:      -h, // top-down rows
		Planes:      1,
		BitCount:    32,
		Compression: biRGB,
		SizeImage:   uint32(w) * uint32(h) * 4,
	}}
	lines, _, err := procGetDIBits.Call(
		dc,
		bmp,
		0,
		uintptr(h),
		uintptr(unsafe.Pointer(&c.img.Pix[0])),
		uintptr(unsafe.Pointer(&info)),
		0, // DIB_RGB_COLORS
	)
	if lines == 0 {
		return nil, callError("GetDIBits", err)
	}
	swapBGRA(c.img.Pix)
	return c.img, nil
}

// swapBGRA turns 32bpp BGRA into straight RGBA with opaque alpha, in place.
// Two pixels per iteration: 1080p is 2M pixels, and the per-pixel version showed
// up as ~3ms in profiles.
func swapBGRA(pix []byte) {
	i := 0
	for ; i+7 < len(pix); i += 8 {
		v := *(*uint64)(unsafe.Pointer(&pix[i]))
		v = ((v & 0x000000FF000000FF) << 16) |
			(v & 0x0000FF000000FF00) |
			((v >> 16) & 0x000000FF000000FF) |
			0xFF000000FF000000
		*(*uint64)(unsafe.Pointer(&pix[i])) = v
	}
	for ; i+3 < len(pix); i += 4 {
		v := *(*uint32)(unsafe.Pointer(&pix[i]))
		v = (v & 0x0000FF00) | ((v & 0x000000FF) << 16) | ((v >> 16) & 0x000000FF) | 0xFF000000
		*(*uint32)(unsafe.Pointer(&pix[i])) = v
	}
}

func (c *capturer) fit(img *image.RGBA, maxWidth int) *image.RGBA {
	srcW, srcH := img.Bounds().Dx(), img.Bounds().Dy()
	if maxWidth <= 0 || srcW <= maxWidth {
		return img
	}
	dstW := maxWidth
	dstH := int((int64(srcH)*int64(dstW) + int64(srcW)/2) / int64(srcW))
	if dstH < 1 {
		dstH = 1
	}
	if c.scaled == nil || c.scaled.Bounds().Dx() != dstW || c.scaled.Bounds().Dy() != dstH {
		c.scaled = image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	}
	scaleBox(img, c.scaled)
	return c.scaled
}

// scaleBox is a plain box (area average) downscale, which is plenty for JPEG
// frames that are going to be compressed anyway. It works on whole 32-bit
// pixels: after swapBGRA every pixel is 0xAABBGGRR, so alpha is opaque.
func scaleBox(src, dst *image.RGBA) {
	sw, sh := src.Bounds().Dx(), src.Bounds().Dy()
	dw, dh := dst.Bounds().Dx(), dst.Bounds().Dy()
	if sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0 {
		return
	}
	srcWords := unsafe.Slice((*uint32)(unsafe.Pointer(&src.Pix[0])), len(src.Pix)/4)
	dstWords := unsafe.Slice((*uint32)(unsafe.Pointer(&dst.Pix[0])), len(dst.Pix)/4)
	srcStride := src.Stride / 4
	dstStride := dst.Stride / 4

	// Horizontal source spans only depend on x, so work them out once.
	x0 := make([]int32, dw)
	x1 := make([]int32, dw)
	for x := 0; x < dw; x++ {
		a := int32(x * sw / dw)
		b := int32((x + 1) * sw / dw)
		if b <= a {
			b = a + 1
		}
		if int(b) > sw {
			b = int32(sw)
		}
		x0[x], x1[x] = a, b
	}
	for y := 0; y < dh; y++ {
		sy0 := y * sh / dh
		sy1 := (y + 1) * sh / dh
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		if sy1 > sh {
			sy1 = sh
		}
		dstRow := dstWords[y*dstStride:]
		for x := 0; x < dw; x++ {
			xa, xb := x0[x], x1[x]
			var r, g, b uint32
			for sy := sy0; sy < sy1; sy++ {
				row := srcWords[sy*srcStride:]
				for sx := xa; sx < xb; sx++ {
					v := row[sx]
					r += v & 0xFF
					g += (v >> 8) & 0xFF
					b += (v >> 16) & 0xFF
				}
			}
			// Box sizes are small (1..4 for the usual 1.5x-3x downscale), so
			// shifts replace the three per-pixel divisions that dominated the
			// profile.
			var rr, gg, bb uint32
			switch n := uint32(xb-xa) * uint32(sy1-sy0); n {
			case 1:
				rr, gg, bb = r, g, b
			case 2:
				rr, gg, bb = r>>1, g>>1, b>>1
			case 4:
				rr, gg, bb = r>>2, g>>2, b>>2
			case 8:
				rr, gg, bb = r>>3, g>>3, b>>3
			default:
				rr, gg, bb = r/n, g/n, b/n
			}
			dstRow[x] = rr&0xFF | (gg&0xFF)<<8 | (bb&0xFF)<<16 | 0xFF000000
		}
	}
}

func encodeJPEG(img *image.RGBA, quality int) ([]byte, error) {
	var buf bytes.Buffer
	buf.Grow(img.Bounds().Dx()*img.Bounds().Dy()/8 + 4096)
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return nil, fmt.Errorf("screencap: jpeg encode: %w", err)
	}
	return buf.Bytes(), nil
}

// isBlack reports whether a sampled set of pixels carries no light at all,
// which is how a failed PrintWindow typically looks.
func isBlack(img *image.RGBA) bool {
	pix := img.Pix
	step := 4
	if len(pix) > 4*8192 {
		step = (len(pix) / 8192) &^ 3
	}
	if step < 4 {
		step = 4
	}
	for i := 0; i+3 < len(pix); i += step {
		if pix[i]|pix[i+1]|pix[i+2] != 0 {
			return false
		}
	}
	return true
}

func windowBounds(hwnd uintptr) rect {
	var r rect
	hr, _, _ := procDwmGetWindowAttribute.Call(
		hwnd,
		dwmwaExtendedFrameBounds,
		uintptr(unsafe.Pointer(&r)),
		unsafe.Sizeof(r),
	)
	if int32(hr) >= 0 && r.width() > 0 && r.height() > 0 {
		return r
	}
	return windowRect(hwnd)
}

func windowRect(hwnd uintptr) rect {
	var r rect
	procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
	return r
}

func callError(op string, err error) error {
	if err == nil {
		return fmt.Errorf("screencap: %s failed", op)
	}
	return fmt.Errorf("screencap: %s failed: %w", op, err)
}
