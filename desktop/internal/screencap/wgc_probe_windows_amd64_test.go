//go:build windows && amd64

package screencap

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// TestWGCWindowFrames is the acceptance probe for the WGC window backend: it
// captures the windows GDI is known to fail on (DirectComposition clients such
// as Chrome or the NetEase Cloud Music player) and prints the mean brightness
// of the last frame, the measured frame rate and the frame size.
//
//	$env:ZVIEWER_TEST_WGC=1; go test -run TestWGCWindowFrames ./internal/screencap/
//
// It is opt-in because it needs those windows open on the interactive desktop.
// Run it from a normal desktop process: Windows rejects the Windows.Graphics.
// Capture interop calls from restricted (AppContainer / sandboxed) tokens with
// E_ACCESSDENIED before it even looks at the window, and PrintWindow of a
// DirectComposition window returns black there as well.
func TestWGCWindowFrames(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_WGC") == "" {
		t.Skip("set ZVIEWER_TEST_WGC=1 to capture real application windows")
	}
	targets := []struct{ name, exe string }{
		{"chrome", "chrome.exe"},
		{"cloudmusic", "cloudmusic.exe"},
		{"explorer", "explorer.exe"},
	}
	for _, target := range targets {
		hwnd := probeFindWindow(target.exe)
		if hwnd == 0 {
			t.Logf("%s: no visible window of %s, skipped", target.name, target.exe)
			continue
		}
		if img, err := (&capturer{hwnd: hwnd}).grabWindowGDI(); err != nil {
			t.Logf("%s hwnd=0x%x gdi: err=%v", target.name, hwnd, err)
		} else {
			t.Logf("%s hwnd=0x%x gdi: brightness=%.1f width=%d", target.name, hwnd, probeBrightness(img), img.Bounds().Dx())
		}
		// Prove the pipeline really ran through WGC before trusting the numbers.
		delivered, disabled, err := probeWGCState(hwnd)
		t.Logf("%s wgc-state: delivered=%d disabled=%v err=%v", target.name, delivered, disabled, err)
		if delivered == 0 || disabled {
			t.Logf("%s: WGC unavailable in this process (restricted token?), the pipeline keeps using GDI", target.name)
		}

		for _, opts := range []Options{
			{FPS: 30, MaxWidth: 1920, Quality: 70},
			{FPS: 10, MaxWidth: 640, Quality: 70},
		} {
			frames, rate, brightness, width := probeCaptureWindow(t, hwnd, opts, 1500*time.Millisecond)
			t.Logf("%s wgc: fps=%d maxw=%d frames=%d %.1ffps brightness=%.1f width=%d",
				target.name, opts.FPS, opts.MaxWidth, frames, rate, brightness, width)
			if delivered > 0 && brightness < 20 {
				t.Errorf("%s: brightness %.1f stays black through the WGC path", target.name, brightness)
			}
		}

		fresh, rate, err := probeWGCDelivery(hwnd, 1200*time.Millisecond)
		t.Logf("%s wgc-raw: fresh=%d %.1f/s err=%v", target.name, fresh, rate, err)
	}
}

// probeCaptureWindow runs the real Frames pipeline and reports the last frame.
func probeCaptureWindow(t *testing.T, hwnd uintptr, opts Options, d time.Duration) (frames int, rate, brightness float64, width int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	start := time.Now()
	var last []byte
	err := Frames(ctx, Target{Kind: "window", HWND: hwnd}, opts, func(frame []byte) error {
		frames++
		last = frame
		return nil
	})
	elapsed := time.Since(start)
	if last == nil {
		t.Logf("Frames: %v", err)
		return frames, 0, 0, 0
	}
	img, derr := jpeg.Decode(bytes.NewReader(last))
	if derr != nil {
		t.Logf("jpeg decode: %v", derr)
		return frames, 0, 0, 0
	}
	return frames, float64(frames) / elapsed.Seconds(), probeBrightness(img), img.Bounds().Dx()
}

// probeWGCDelivery counts the frames the WGC session itself produces, without
// the pipeline's repeat-the-last-frame logic.
func probeWGCDelivery(hwnd uintptr, d time.Duration) (fresh int, rate float64, err error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	c, err := newWGCCapturer(hwnd)
	if err != nil {
		return 0, 0, err
	}
	defer c.close()
	start := time.Now()
	deadline := start.Add(d)
	for time.Now().Before(deadline) {
		switch _, gerr := c.grab(); {
		case gerr == nil:
			fresh++
		case gerr == errFrameSkipped:
			time.Sleep(2 * time.Millisecond)
		default:
			return fresh, float64(fresh) / time.Since(start).Seconds(), gerr
		}
	}
	return fresh, float64(fresh) / time.Since(start).Seconds(), nil
}

// probeBrightness averages the colour channels over a sample grid of img.
func probeBrightness(img image.Image) float64 {
	b := img.Bounds()
	stepX, stepY := b.Dx()/64+1, b.Dy()/64+1
	var sum float64
	var n int
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		for x := b.Min.X; x < b.Max.X; x += stepX {
			r, g, bl, _ := img.At(x, y).RGBA()
			sum += float64((r>>8)+(g>>8)+(bl>>8)) / 3
			n++
		}
	}
	if n == 0 {
		return 0
	}
	return sum / float64(n)
}

var (
	probeUser32             = windows.NewLazySystemDLL("user32.dll")
	probeEnumWindows        = probeUser32.NewProc("EnumWindows")
	probeIsWindowVisible    = probeUser32.NewProc("IsWindowVisible")
	probeGetWindowRect      = probeUser32.NewProc("GetWindowRect")
	probeGetWindowThreadPID = probeUser32.NewProc("GetWindowThreadProcessId")
)

// probeFindWindow returns the first visible top-level window of exe.
func probeFindWindow(exe string) uintptr {
	var found uintptr
	cb := windows.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		if found != 0 {
			return 1
		}
		if visible, _, _ := probeIsWindowVisible.Call(hwnd); visible == 0 {
			return 1
		}
		// Skip the 1x1 helper windows that every explorer process owns.
		var r rect
		if ok, _, _ := probeGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r))); ok == 0 ||
			r.Right-r.Left < 200 || r.Bottom-r.Top < 150 {
			return 1
		}
		var pid uint32
		probeGetWindowThreadPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if pid == 0 {
			return 1
		}
		h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
		if err != nil {
			return 1
		}
		defer windows.CloseHandle(h)
		buf := make([]uint16, windows.MAX_PATH)
		size := uint32(len(buf))
		if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
			return 1
		}
		if strings.EqualFold(filepath.Base(windows.UTF16ToString(buf[:size])), exe) {
			found = hwnd
			return 0
		}
		return 1
	})
	probeEnumWindows.Call(cb, 0)
	return found
}

// probeWGCState drives the same grabWindow dispatch the pipeline uses and
// reports whether the frames really came from the WGC session.
func probeWGCState(hwnd uintptr) (delivered int, disabled bool, err error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	c, err := newCapturer(Target{Kind: "window", HWND: hwnd})
	if err != nil {
		return 0, false, err
	}
	defer c.closeWGC()
	for i := 0; i < 8; i++ {
		c.grabWindow()
		time.Sleep(80 * time.Millisecond)
	}
	if c.wgc == nil {
		return 0, false, nil
	}
	if c.wgc.cap != nil {
		delivered = c.wgc.cap.delivered
	}
	return delivered, c.wgc.disabled, nil
}
