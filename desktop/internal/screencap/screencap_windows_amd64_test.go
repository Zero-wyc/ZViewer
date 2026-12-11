//go:build windows && amd64

package screencap

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image/jpeg"
	"os"
	"testing"
	"time"
)

func TestScreens(t *testing.T) {
	screens, err := Screens()
	if err != nil {
		t.Fatalf("Screens: %v", err)
	}
	if len(screens) == 0 {
		t.Fatal("Screens returned no monitors")
	}
	primary := 0
	for i, s := range screens {
		if s.Index != i+1 {
			t.Errorf("screen %d has index %d, want %d", i, s.Index, i+1)
		}
		if s.Width <= 0 || s.Height <= 0 {
			t.Errorf("screen %d (%s) has invalid size %dx%d", s.Index, s.Name, s.Width, s.Height)
		}
		if s.Name == "" {
			t.Errorf("screen %d has empty name", s.Index)
		}
		if s.Primary {
			primary++
		}
		t.Logf("screen %d: name=%q size=%dx%d primary=%v", s.Index, s.Name, s.Width, s.Height, s.Primary)
	}
	if primary != 1 {
		t.Errorf("expected exactly one primary screen, got %d", primary)
	}
}

func TestScreenFrames(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_CAPTURE") != "1" {
		t.Skip("set ZVIEWER_TEST_CAPTURE=1 to capture real frames")
	}
	const want = 10
	const maxWidth = 1280

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	stop := errors.New("captured enough frames")
	var frames, totalBytes int
	var totalInterval time.Duration
	last := time.Now()

	err := Frames(ctx, Target{Kind: "screen"}, Options{FPS: 30, MaxWidth: maxWidth, Quality: 70}, func(data []byte) error {
		now := time.Now()
		if frames > 0 {
			totalInterval += now.Sub(last)
		}
		last = now

		img, err := jpeg.Decode(bytes.NewReader(data))
		if err != nil {
			return fmt.Errorf("jpeg.Decode: %w", err)
		}
		b := img.Bounds()
		if b.Dx() <= 0 || b.Dy() <= 0 {
			return fmt.Errorf("decoded frame is empty: %v", b)
		}
		if b.Dx() > maxWidth {
			return fmt.Errorf("decoded frame width %d exceeds MaxWidth %d", b.Dx(), maxWidth)
		}
		frames++
		totalBytes += len(data)
		t.Logf("frame %d: %dx%d %d bytes", frames, b.Dx(), b.Dy(), len(data))
		if frames >= want {
			return stop
		}
		return nil
	})
	if !errors.Is(err, stop) {
		t.Fatalf("Frames: %v", err)
	}
	if frames != want {
		t.Fatalf("got %d frames, want %d", frames, want)
	}

	avg := totalInterval / time.Duration(want-1)
	t.Logf("captured %d frames: avg %v/frame (%.1f fps), avg %d bytes/frame",
		frames, avg, float64(time.Second)/float64(avg), totalBytes/frames)
}
