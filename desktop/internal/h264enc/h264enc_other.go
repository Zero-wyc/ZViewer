//go:build !windows || !amd64

// Package h264enc is only implemented on windows/amd64, where Media Foundation
// exposes hardware H.264 encoder MFTs. Everywhere else every entry point
// reports ErrUnsupported instead of silently doing nothing, so callers can fall
// back to the CPU (JPEG) path unconditionally.
package h264enc

import (
	"image"
)

// ErrUnsupported is returned by every entry point of this package on platforms
// other than windows/amd64.
var ErrUnsupported = errorString("h264enc: Media Foundation H.264 encoding is only implemented on windows/amd64")

// errorString keeps this file free of imports beyond image.
type errorString string

func (e errorString) Error() string { return string(e) }

// Config describes the stream an Encoder would produce. It is declared here so
// that portable code can build one without a build tag.
type Config struct {
	Width   int
	Height  int
	FPS     int // frames per second
	Bitrate int // bit/s
}

// Encoder is the unsupported-platform stand-in. A nil *Encoder is valid for
// every method, so a failed Open cannot turn into a nil dereference.
type Encoder struct{}

// Open always fails with ErrUnsupported.
func Open(cfg Config) (*Encoder, error) { return nil, ErrUnsupported }

// Name reports that no encoder exists on this platform.
func (e *Encoder) Name() string { return "unsupported" }

// Hardware is always false: no Media Foundation hardware MFT exists here.
func (e *Encoder) Hardware() bool { return false }

// Encode always fails with ErrUnsupported.
func (e *Encoder) Encode(rgba *image.RGBA, forceKey bool) ([][]byte, error) {
	return nil, ErrUnsupported
}

// Close is a no-op that still reports ErrUnsupported, so a caller that treats a
// Close error as fatal does not do so on the wrong platform by accident.
func (e *Encoder) Close() error { return ErrUnsupported }
