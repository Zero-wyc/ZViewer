//go:build windows && amd64

package screencap

import (
	"context"
	"errors"
	"image"
	"os"
	"runtime"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32DuplTest       = windows.NewLazySystemDLL("user32.dll")
	procGetCursorPosTest = user32DuplTest.NewProc("GetCursorPos")
	procSetCursorPosTest = user32DuplTest.NewProc("SetCursorPos")
)

type duplTestPoint struct {
	X int32
	Y int32
}

// cursorPosition and setCursorPosition exist because a static desktop produces
// no Desktop Duplication frames at all: a one-pixel cursor move makes the
// compositor present a frame, which is what the timing loop needs.
func cursorPosition() (duplTestPoint, bool) {
	var p duplTestPoint
	r, _, _ := procGetCursorPosTest.Call(uintptr(unsafe.Pointer(&p)))
	return p, r != 0
}

func setCursorPosition(p duplTestPoint) {
	procSetCursorPosTest.Call(uintptr(p.X), uintptr(p.Y))
}

func millis(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// checkDXGILayouts validates the hand-written SDK structures against the sizes
// and offsets the Windows SDK headers specify (dxgi1_2.h, d3d11.h). These are
// compile-time constants as well; this is the readable half of that check.
func checkDXGILayouts(t *testing.T) {
	t.Helper()
	sizes := []struct {
		name      string
		got, want uintptr
	}{
		{"DXGI_MODE_DESC", unsafe.Sizeof(dxgiModeDesc{}), 28},
		{"DXGI_OUTDUPL_DESC", unsafe.Sizeof(dxgiOutduplDesc{}), 36},
		{"DXGI_OUTPUT_DESC", unsafe.Sizeof(dxgiOutputDesc{}), 96},
		{"DXGI_OUTDUPL_FRAME_INFO", unsafe.Sizeof(dxgiOutduplFrameInfo{}), 48},
		{"D3D11_TEXTURE2D_DESC", unsafe.Sizeof(d3d11Texture2DDesc{}), 44},
		{"D3D11_MAPPED_SUBRESOURCE", unsafe.Sizeof(d3d11MappedSubresource{}), 16},
	}
	for _, s := range sizes {
		if s.got != s.want {
			t.Errorf("%s is %d bytes, the SDK header says %d", s.name, s.got, s.want)
		}
	}
	offsets := []struct {
		name      string
		got, want uintptr
	}{
		{"DXGI_OUTPUT_DESC.DesktopCoordinates", unsafe.Offsetof(dxgiOutputDesc{}.DesktopCoordinates), 64},
		{"DXGI_OUTDUPL_FRAME_INFO.AccumulatedFrames", unsafe.Offsetof(dxgiOutduplFrameInfo{}.AccumulatedFrames), 16},
		{"DXGI_OUTDUPL_FRAME_INFO.PointerPosition", unsafe.Offsetof(dxgiOutduplFrameInfo{}.PointerPosition), 28},
		{"DXGI_OUTDUPL_FRAME_INFO.TotalMetadataBufferSize", unsafe.Offsetof(dxgiOutduplFrameInfo{}.TotalMetadataBufferSize), 40},
		{"D3D11_TEXTURE2D_DESC.Format", unsafe.Offsetof(d3d11Texture2DDesc{}.Format), 16},
		{"D3D11_TEXTURE2D_DESC.SampleDesc", unsafe.Offsetof(d3d11Texture2DDesc{}.SampleDesc), 20},
		{"D3D11_TEXTURE2D_DESC.CPUAccessFlags", unsafe.Offsetof(d3d11Texture2DDesc{}.CPUAccessFlags), 36},
	}
	for _, o := range offsets {
		if o.got != o.want {
			t.Errorf("%s is at offset %d, the SDK header says %d", o.name, o.got, o.want)
		}
	}
}

// TestDuplication measures the DXGI Desktop Duplication backend on monitor 1:
// 60 grabs with the per-frame cost, then a pass where the frame is already
// pending so the number is the pure copy + read-back cost. Finally it checks
// the returned image: size, stride, opaque alpha and non-black pixels.
//
// Opt-in, because it needs an interactive desktop and a real GPU:
//
//	cd 源码/desktop; $env:ZVIEWER_TEST_DXGI="1"; go test ./internal/screencap/ -run TestDuplication -v -count=1
//
// Machines without a duplicatable output (RDP session, VirtualBox, no D3D11)
// skip and print the HRESULT that refused; they never fail.
func TestDuplication(t *testing.T) {
	checkDXGILayouts(t)

	if os.Getenv("ZVIEWER_TEST_DXGI") != "1" {
		t.Skip("set ZVIEWER_TEST_DXGI=1 to exercise DXGI desktop duplication")
	}

	// D3D11's immediate context and the duplication are single-threaded
	// objects; pin this goroutine the way the capture pipeline does.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	monitors, err := enumerateMonitors()
	if err != nil {
		t.Skipf("enumerateMonitors: %v", err)
	}
	if len(monitors) < 1 {
		t.Skip("no monitors to capture")
	}
	m := monitors[0]

	openStart := time.Now()
	d, err := newDuplicator(1)
	openDur := time.Since(openStart)
	if err != nil {
		if errors.Is(err, errDXGIUnavailable) {
			t.Skipf("DXGI desktop duplication unavailable on this machine: %v", err)
		}
		t.Fatalf("newDuplicator(1): %v", err)
	}
	defer d.close()
	t.Logf("opened in %.2fms: monitor 1 %q %dx%d", millis(openDur), m.name, m.bounds.width(), m.bounds.height())
	t.Logf("duplication mode: %dx%d", d.expectW, d.expectH)

	ctx := context.Background()

	origin, haveCursor := cursorPosition()
	if haveCursor {
		defer setCursorPosition(origin)
	} else {
		t.Log("cursor unavailable, timing may include AcquireNextFrame timeouts")
	}
	nudge := func(i int) {
		if haveCursor {
			// Two adjacent x positions, so every iteration changes the desktop.
			setCursorPosition(duplTestPoint{X: origin.X + int32(i&1), Y: origin.Y})
		}
	}

	const iterations = 60
	var (
		frames     int
		skipped    int
		sum        time.Duration
		lo         = time.Duration(1 << 62)
		hi         time.Duration
		last       *image.RGBA
		lastW      int
		lastH      int
		sizeStable = true
	)
	start := time.Now()
	for i := 0; i < iterations; i++ {
		nudge(i)
		t0 := time.Now()
		img, gerr := d.grab(ctx)
		el := time.Since(t0)
		if gerr != nil {
			if errors.Is(gerr, errFrameSkipped) {
				skipped++
				continue
			}
			t.Fatalf("grab #%d: %v", i, gerr)
		}
		frames++
		sum += el
		if el < lo {
			lo = el
		}
		if el > hi {
			hi = el
		}
		b := img.Bounds()
		if last != nil && (b.Dx() != lastW || b.Dy() != lastH) {
			sizeStable = false
		}
		last, lastW, lastH = img, b.Dx(), b.Dy()
	}
	elapsed := time.Since(start)
	if frames == 0 {
		t.Fatalf("no frame captured in %d grabs (%d AcquireNextFrame timeouts)", iterations, skipped)
	}
	avg := sum / time.Duration(frames)
	t.Logf("pass 1 (grab while the desktop updates): %d frames, %d skipped, %.1fms wall", frames, skipped, millis(elapsed))
	t.Logf("  per frame: avg %.2fms, min %.2fms, max %.2fms", millis(avg), millis(lo), millis(hi))
	t.Logf("  sustained %.1f fps (%.1f grabs/s)", float64(frames)/elapsed.Seconds(), float64(iterations)/elapsed.Seconds())

	// Pass 2: let the nudge reach the compositor before grabbing, so
	// AcquireNextFrame returns immediately and only the copy + Map read-back is
	// measured. This is the number that matters once the pipeline runs at 30fps.
	const steady = 20
	var (
		sFrames int
		sSum    time.Duration
		sLo     = time.Duration(1 << 62)
		sHi     time.Duration
	)
	for i := 0; i < steady; i++ {
		nudge(i)
		time.Sleep(20 * time.Millisecond)
		t0 := time.Now()
		img, gerr := d.grab(ctx)
		el := time.Since(t0)
		if gerr != nil {
			if errors.Is(gerr, errFrameSkipped) {
				continue
			}
			t.Fatalf("steady grab #%d: %v", i, gerr)
		}
		sFrames++
		sSum += el
		if el < sLo {
			sLo = el
		}
		if el > sHi {
			sHi = el
		}
		last, lastW, lastH = img, img.Bounds().Dx(), img.Bounds().Dy()
	}
	if sFrames > 0 {
		t.Logf("pass 2 (frame already pending, pure copy+read-back): avg %.2fms, min %.2fms, max %.2fms over %d frames",
			millis(sSum/time.Duration(sFrames)), millis(sLo), millis(sHi), sFrames)
	} else {
		t.Log("pass 2: every grab timed out (desktop never changed)")
	}

	// --- frame validation ---------------------------------------------------
	if last == nil {
		t.Fatal("no frame to validate")
	}
	if !sizeStable {
		t.Errorf("frame size changed between grabs")
	}
	if lastW != int(m.bounds.width()) || lastH != int(m.bounds.height()) {
		t.Errorf("frame is %dx%d, monitor 1 is %dx%d", lastW, lastH, m.bounds.width(), m.bounds.height())
	}
	if last.Bounds().Min != (image.Point{}) {
		t.Errorf("frame bounds start at %v, want (0,0)", last.Bounds().Min)
	}
	if last.Stride != 4*lastW {
		t.Errorf("stride is %d, want %d", last.Stride, 4*lastW)
	}

	// Sample the frame: a real desktop is never completely black, and swapBGRA
	// must have forced alpha opaque.
	nonBlack, samples, alphaOK := 0, 0, true
	pix := last.Pix
	for off := 0; off+4 <= len(pix); off += 4 * 101 {
		samples++
		if pix[off]|pix[off+1]|pix[off+2] != 0 {
			nonBlack++
		}
		if pix[off+3] != 0xFF {
			alphaOK = false
		}
	}
	t.Logf("sampled %d pixels: %d non-black (%.1f%%)", samples, nonBlack, 100*float64(nonBlack)/float64(samples))
	if nonBlack == 0 {
		t.Errorf("captured frame is entirely black")
	}
	if !alphaOK {
		t.Errorf("captured frame has non-opaque alpha")
	}
}
