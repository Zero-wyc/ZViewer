//go:build windows && amd64

package shareaudio

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"
)

// Opt in to a device smoke test. Never stores or transmits samples.
func TestDeviceInitialization(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_AUDIO_DEVICE") != "1" {
		t.Skip("requires a Windows playback device")
	}
	for _, mode := range []string{"process", "exclude-process", "exclude-self", "system"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			ready := false
			err := Capture(ctx, mode, uint32(os.Getpid()), nil, func() { ready = true; cancel() }, func([]byte) {})
			if !ready || !errors.Is(err, context.Canceled) {
				t.Fatalf("ready=%v, err=%v", ready, err)
			}
		})
	}
}
