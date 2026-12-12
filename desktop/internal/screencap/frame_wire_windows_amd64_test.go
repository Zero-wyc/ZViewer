//go:build windows && amd64

package screencap

import (
	"encoding/binary"
	"image"
	"image/color"
	"testing"
)

func fillImage(width, height int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			img.SetRGBA(x, y, color.RGBA{
				R: uint8((x * 7) % 256),
				G: uint8((y * 11) % 256),
				B: uint8((x*y + 3) % 256),
				A: 255,
			})
		}
	}
	return img
}

func TestEncodeFrameRawI420Layout(t *testing.T) {
	img := fillImage(64, 48)
	data, err := encodeFrame(img, Options{Raw: true})
	if err != nil {
		t.Fatalf("encodeFrame: %v", err)
	}
	if len(data) < frameWireHeaderSize {
		t.Fatalf("payload too short: %d", len(data))
	}
	if data[0] != frameWireVersion {
		t.Fatalf("version = %d", data[0])
	}
	if data[1] != frameFormatI420 {
		t.Fatalf("format = %d", data[1])
	}
	if got := binary.LittleEndian.Uint16(data[2:4]); got != 64 {
		t.Fatalf("width = %d", got)
	}
	if got := binary.LittleEndian.Uint16(data[4:6]); got != 48 {
		t.Fatalf("height = %d", got)
	}
	want := frameWireHeaderSize + 64*48 + 2*(64*48/4)
	if len(data) != want {
		t.Fatalf("payload = %d, want %d", len(data), want)
	}
}

func TestEncodeFrameOddSizeIsTrimmed(t *testing.T) {
	img := fillImage(65, 49)
	data, err := encodeFrame(img, Options{Raw: true})
	if err != nil {
		t.Fatalf("encodeFrame: %v", err)
	}
	if got := binary.LittleEndian.Uint16(data[2:4]); got != 64 {
		t.Fatalf("width = %d, want 64", got)
	}
	if got := binary.LittleEndian.Uint16(data[4:6]); got != 48 {
		t.Fatalf("height = %d, want 48", got)
	}
}

func TestEncodeFrameI420MatchesLumaFormula(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	// 纯红、纯绿、纯蓝、白
	img.SetRGBA(0, 0, color.RGBA{R: 255, A: 255})
	img.SetRGBA(1, 0, color.RGBA{G: 255, A: 255})
	img.SetRGBA(0, 1, color.RGBA{B: 255, A: 255})
	img.SetRGBA(1, 1, color.RGBA{R: 255, G: 255, B: 255, A: 255})
	data, err := encodeFrame(img, Options{Raw: true})
	if err != nil {
		t.Fatalf("encodeFrame: %v", err)
	}
	yPlane := data[frameWireHeaderSize:]
	wantY := []byte{
		byte((66*255+128)>>8 + 16),  // 红 → 82
		byte((129*255+128)>>8 + 16), // 绿 → 145
		byte((25*255+128)>>8 + 16),  // 蓝 → 41
		byte((66*255+129*255+25*255+128)>>8 + 16),
	}
	for i := range wantY {
		if yPlane[i] != wantY[i] {
			t.Fatalf("Y[%d] = %d, want %d", i, yPlane[i], wantY[i])
		}
	}
	// 色度取 4 个像素的平均：R=(255+255)/4≈128, G=128, B=128 → 灰
	u := yPlane[4]
	v := yPlane[5]
	if u < 126 || u > 130 || v < 126 || v > 130 {
		t.Fatalf("chroma = (%d, %d), want ~128", u, v)
	}
}

func TestEncodeFrameJPEGKeepsHeader(t *testing.T) {
	img := fillImage(32, 24)
	data, err := encodeFrame(img, Options{Quality: 80})
	if err != nil {
		t.Fatalf("encodeFrame: %v", err)
	}
	if data[1] != frameFormatJPEG {
		t.Fatalf("format = %d", data[1])
	}
	if got := binary.LittleEndian.Uint16(data[2:4]); got != 32 {
		t.Fatalf("width = %d", got)
	}
	if len(data) <= frameWireHeaderSize {
		t.Fatalf("empty jpeg payload")
	}
	if data[frameWireHeaderSize] != 0xFF || data[frameWireHeaderSize+1] != 0xD8 {
		t.Fatalf("payload is not a JPEG: %x", data[frameWireHeaderSize:frameWireHeaderSize+2])
	}
}
