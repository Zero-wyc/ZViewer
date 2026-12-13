//go:build windows && amd64

package screencap

import (
	"context"
	"errors"
	"image"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	gdiPerf                = windows.NewLazySystemDLL("gdi32.dll")
	procStretchBltPerf     = gdiPerf.NewProc("StretchBlt")
	procSetStretchModePerf = gdiPerf.NewProc("SetStretchBltMode")
	// procCreateDIBSection 由 screencap_windows_amd64.go 声明（生产的 DIB 通路
	// 也用它），这里不要再声明一遍。
)

type stretchCapturer struct {
	srcDC  uintptr
	memDC  uintptr
	bmp    uintptr
	old    uintptr
	bits   unsafe.Pointer
	img    *image.RGBA
	sx     int32
	sy     int32
	sw, sh int32
	dw, dh int32
	err    error
}

func newStretchCapturer(monitorIndex int, targetWidth int, mode uintptr) *stretchCapturer {
	s := &stretchCapturer{}
	monitors, err := enumerateMonitors()
	if err != nil || monitorIndex < 1 || monitorIndex > len(monitors) {
		s.err = err
		return s
	}
	m := monitors[monitorIndex-1]
	s.sx, s.sy = m.bounds.Left, m.bounds.Top
	s.sw, s.sh = m.bounds.width(), m.bounds.height()
	if s.sw <= 0 || s.sh <= 0 {
		s.err = errFrameSkipped
		return s
	}
	s.dw = int32(targetWidth)
	s.dh = int32((int64(s.sh)*int64(s.dw) + int64(s.sw)/2) / int64(s.sw))
	if s.dh < 1 {
		s.dh = 1
	}
	driver, _ := windows.UTF16PtrFromString("DISPLAY")
	name, _ := windows.UTF16PtrFromString("\\\\.\\DISPLAY" + itoa(displayNumber(m.name)))
	dc, _, callErr := procCreateDCW.Call(uintptr(unsafe.Pointer(driver)), uintptr(unsafe.Pointer(name)), 0, 0)
	if dc == 0 {
		s.err = callError("CreateDC", callErr)
		return s
	}
	s.srcDC = dc
	mem, _, callErr := procCreateCompatibleDC.Call(dc)
	if mem == 0 {
		s.err = callError("CreateCompatibleDC", callErr)
		return s
	}
	s.memDC = mem
	info := bitmapInfo{Header: bitmapInfoHeader{
		Size:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		Width:       s.dw,
		Height:      -s.dh,
		Planes:      1,
		BitCount:    32,
		Compression: biRGB,
		SizeImage:   uint32(s.dw) * uint32(s.dh) * 4,
	}}
	bmp, _, callErr := procCreateDIBSection.Call(mem, uintptr(unsafe.Pointer(&info)), 0, uintptr(unsafe.Pointer(&s.bits)), 0, 0)
	if bmp == 0 {
		s.err = callError("CreateDIBSection", callErr)
		return s
	}
	s.bmp = bmp
	if old, _, _ := procSelectObject.Call(mem, bmp); old == 0 || old == ^uintptr(0) {
		s.err = callError("SelectObject", callErr)
		return s
	} else {
		s.old = old
	}
	if r, _, _ := procSetStretchModePerf.Call(mem, mode); r == 0 {
		s.err = callError("SetStretchBltMode", callErr)
		return s
	}
	s.img = image.NewRGBA(image.Rect(0, 0, int(s.dw), int(s.dh)))
	return s
}

func (s *stretchCapturer) grab() (*image.RGBA, error) {
	if s.err != nil {
		return nil, s.err
	}
	r, _, callErr := procStretchBltPerf.Call(
		s.memDC, 0, 0, uintptr(s.dw), uintptr(s.dh),
		s.srcDC, uintptr(s.sx), uintptr(s.sy), uintptr(s.sw), uintptr(s.sh),
		srcCopy,
	)
	if r == 0 {
		return nil, callError("StretchBlt", callErr)
	}
	copy(s.img.Pix, unsafe.Slice((*byte)(s.bits), len(s.img.Pix)))
	swapBGRA(s.img.Pix)
	return s.img, nil
}

func (s *stretchCapturer) close() {
	if s.memDC != 0 {
		if s.old != 0 {
			procSelectObject.Call(s.memDC, s.old)
		}
		procDeleteDC.Call(s.memDC)
	}
	if s.bmp != 0 {
		procDeleteObject.Call(s.bmp)
	}
	if s.srcDC != 0 {
		procDeleteDC.Call(s.srcDC)
	}
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	var buf [8]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}

// 临时性能探针：ZVIEWER_TEST_PERF=1 时跑，量化各阶段耗时，决定优化方向。
func TestPerfProbe(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_PERF") != "1" {
		t.Skip("set ZVIEWER_TEST_PERF=1")
	}
	screens, err := Screens()
	if err != nil || len(screens) == 0 {
		t.Fatalf("screens: %v", err)
	}
	primary := screens[0]
	for _, s := range screens {
		if s.Primary {
			primary = s
		}
	}
	t.Logf("screen index=%d %dx%d", primary.Index, primary.Width, primary.Height)

	c, err := newCapturer(Target{Kind: "monitor", Index: primary.Index})
	if err != nil {
		t.Fatalf("capturer: %v", err)
	}

	measure := func(name string, n int, fn func() error) {
		if err := fn(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		start := time.Now()
		for i := 0; i < n; i++ {
			if err := fn(); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
		}
		el := time.Since(start) / time.Duration(n)
		t.Logf("%-30s %8.2f ms  %5.1f fps", name, float64(el.Microseconds())/1000, 1e9/float64(el.Nanoseconds()))
	}

	var grabbed *image.RGBA
	measure("grab", 40, func() error {
		v, err := c.grab()
		grabbed = v
		return err
	})
	if grabbed == nil {
		t.Fatal("no frame")
	}
	t.Logf("frame %dx%d", grabbed.Bounds().Dx(), grabbed.Bounds().Dy())

	measure("grab+fit->1280", 40, func() error {
		v, err := c.grab()
		if err != nil {
			return err
		}
		_ = c.fit(v, 1280)
		return nil
	})
	measure("grab+fit->1920", 40, func() error {
		v, err := c.grab()
		if err != nil {
			return err
		}
		_ = c.fit(v, 1920)
		return nil
	})
	measure("jpeg 1920 q70", 20, func() error {
		_, err := encodeJPEG(grabbed, 70)
		return err
	})
	scaled := c.fit(grabbed, 1280)
	measure("jpeg 1280 q70", 30, func() error {
		_, err := encodeJPEG(scaled, 70)
		return err
	})
	measure("full serial ->1280", 20, func() error {
		v, err := c.grab()
		if err != nil {
			return err
		}
		_, err = encodeJPEG(c.fit(v, 1280), 70)
		return err
	})

	for _, mode := range []struct {
		name string
		flag uintptr
	}{{"HALFTONE", 4}, {"COLORONCOLOR", 3}} {
		s := newStretchCapturer(primary.Index, 1280, mode.flag)
		if s.err != nil {
			t.Logf("stretch %s: %v", mode.name, s.err)
			s.close()
			continue
		}
		var frame *image.RGBA
		measure("stretch "+mode.name+"->1280", 40, func() error {
			v, err := s.grab()
			frame = v
			return err
		})
		if frame != nil {
			t.Logf("stretch frame %dx%d", frame.Bounds().Dx(), frame.Bounds().Dy())
		}
		measure("stretch+jpeg "+mode.name+"->1280", 25, func() error {
			v, err := s.grab()
			if err != nil {
				return err
			}
			_, err = encodeJPEG(v, 70)
			return err
		})
		s.close()
	}
}

// 拆解 grab 的三个阶段，并比较 CAPTUREBLT 开关的差异。
func TestPerfProbeBlit(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_PERF") != "1" {
		t.Skip("set ZVIEWER_TEST_PERF=1")
	}
	monitors, err := enumerateMonitors()
	if err != nil || len(monitors) == 0 {
		t.Fatalf("monitors: %v", err)
	}
	m := monitors[0]
	driver, _ := windows.UTF16PtrFromString("DISPLAY")
	name, _ := windows.UTF16PtrFromString("\\\\.\\DISPLAY" + itoa(displayNumber(m.name)))
	srcDC, _, callErr := procCreateDCW.Call(uintptr(unsafe.Pointer(driver)), uintptr(unsafe.Pointer(name)), 0, 0)
	if srcDC == 0 {
		t.Fatalf("CreateDC: %v", callErr)
	}
	defer procDeleteDC.Call(srcDC)
	w, h := m.bounds.width(), m.bounds.height()

	memDC, _, _ := procCreateCompatibleDC.Call(srcDC)
	defer procDeleteDC.Call(memDC)
	bmp, _, _ := procCreateCompatibleBitmap.Call(srcDC, uintptr(w), uintptr(h))
	defer procDeleteObject.Call(bmp)
	old, _, _ := procSelectObject.Call(memDC, bmp)

	img := image.NewRGBA(image.Rect(0, 0, int(w), int(h)))
	info := bitmapInfo{Header: bitmapInfoHeader{
		Size: uint32(unsafe.Sizeof(bitmapInfoHeader{})), Width: w, Height: -h, Planes: 1,
		BitCount: 32, Compression: biRGB, SizeImage: uint32(w) * uint32(h) * 4,
	}}
	dib := func() error {
		lines, _, e := procGetDIBits.Call(memDC, bmp, 0, uintptr(h),
			uintptr(unsafe.Pointer(&img.Pix[0])), uintptr(unsafe.Pointer(&info)), 0)
		if lines == 0 {
			return callError("GetDIBits", e)
		}
		return nil
	}

	timeIt := func(name string, n int, fn func() error) {
		if err := fn(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		start := time.Now()
		for i := 0; i < n; i++ {
			if err := fn(); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
		}
		el := time.Since(start) / time.Duration(n)
		t.Logf("%-32s %8.2f ms", name, float64(el.Microseconds())/1000)
	}

	for _, flags := range []struct {
		name string
		v    uintptr
	}{{"SRCCOPY", srcCopy}, {"SRCCOPY|CAPTUREBLT", srcCopy | captureBlt}} {
		timeIt("BitBlt "+flags.name, 60, func() error {
			r, _, e := procBitBlt.Call(memDC, 0, 0, uintptr(w), uintptr(h), srcDC, 0, 0, flags.v)
			if r == 0 {
				return callError("BitBlt", e)
			}
			return nil
		})
	}
	timeIt("GetDIBits 1080p", 60, dib)
	timeIt("swapBGRA 1080p", 60, func() error { swapBGRA(img.Pix); return nil })
	timeIt("copy 3.7MB", 60, func() error { copy(img.Pix, img.Pix); return nil })
	procSelectObject.Call(memDC, old)
}

// 编码并行度验证：N 个 goroutine 同时编码不同帧，看吞吐是否线性。
func TestPerfProbeParallelEncode(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_PERF") != "1" {
		t.Skip("set ZVIEWER_TEST_PERF=1")
	}
	monitors, err := enumerateMonitors()
	if err != nil || len(monitors) == 0 {
		t.Fatalf("monitors: %v", err)
	}
	c, err := newCapturer(Target{Kind: "monitor", Index: 1})
	if err != nil {
		t.Fatalf("capturer: %v", err)
	}
	frame, err := c.grab()
	if err != nil {
		t.Fatalf("grab: %v", err)
	}
	frames := []*image.RGBA{c.fit(frame, 1280), c.fit(frame, 1920)}
	t.Logf("GOMAXPROCS=%d", runtime.GOMAXPROCS(0))
	for _, f := range frames {
		w := f.Bounds().Dx()
		for _, workers := range []int{1, 2, 3, 4} {
			start := time.Now()
			var wg sync.WaitGroup
			per := 6
			for i := 0; i < workers; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for j := 0; j < per; j++ {
						_, _ = encodeJPEG(f, 70)
					}
				}()
			}
			wg.Wait()
			total := workers * per
			el := time.Since(start)
			t.Logf("width=%d workers=%d frames=%d  %.1f ms/frame throughput  %.1f fps",
				w, workers, total, float64(el.Microseconds())/1000/float64(total), float64(total)/el.Seconds())
		}
	}
}

// 端到端吞吐：Frames 在给定档位下实际交付多少帧。
func TestPerfProbeThroughput(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_PERF") != "1" {
		t.Skip("set ZVIEWER_TEST_PERF=1")
	}
	for _, settings := range []struct {
		fps   int
		width int
	}{{60, 1280}, {60, 1920}, {30, 1280}} {
		count := 0
		bytes := 0
		start := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		err := Frames(ctx, Target{Kind: "monitor", Index: 1}, Options{
			FPS: settings.fps, MaxWidth: settings.width, Quality: 70,
		}, func(jpeg []byte) error {
			count++
			bytes += len(jpeg)
			return nil
		})
		cancel()
		if err != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			t.Fatalf("frames: %v", err)
		}
		el := time.Since(start).Seconds()
		denom := int64(count)
		if denom < 1 {
			denom = 1
		}
		t.Logf("fps=%d width=%d -> %d frames in %.2fs = %.1f fps, avg %.0f KB/frame",
			settings.fps, settings.width, count, el, float64(count)/el, float64(bytes)/float64(denom)/1024)
	}
}
