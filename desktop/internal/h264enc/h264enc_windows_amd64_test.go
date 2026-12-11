//go:build windows && amd64

package h264enc

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"
)

// The tests drive a real GPU encoder, so they only run on request:
//
//	$env:ZVIEWER_TEST_H264=1; go test ./internal/h264enc/ -v -count=1
const testEnvVar = "ZVIEWER_TEST_H264"

func skipUnlessEnabled(t *testing.T) {
	t.Helper()
	if os.Getenv(testEnvVar) != "1" {
		t.Skipf("set %s=1 to run the Media Foundation H.264 encoder tests", testEnvVar)
	}
}

// frameResult is one Encode call.
type frameResult struct {
	ms    float64
	aus   int
	bytes int
	key   bool
	// nalTypes is the NAL unit type sequence of the first access unit of the
	// frame, e.g. [7 8 5] for an IDR that carries its SPS/PPS inline.
	nalTypes []int
}

// runEncode feeds frames of moving content through enc and returns the
// concatenated Annex-B stream plus per-frame timings.
func runEncode(t *testing.T, enc *Encoder, cfg Config, frames int) ([]byte, []frameResult, time.Duration) {
	t.Helper()

	img := image.NewRGBA(image.Rect(0, 0, cfg.Width, cfg.Height))
	base := image.NewRGBA(img.Rect)
	paintDesktop(base)
	copy(img.Pix, base.Pix)

	results := make([]frameResult, 0, frames)
	var stream []byte
	start := time.Now()
	for i := 0; i < frames; i++ {
		// Every frame is a full new screen: restore the background and draw the
		// moving widgets. This happens outside the timed section.
		copy(img.Pix, base.Pix)
		animate(img, i)

		t0 := time.Now()
		aus, err := enc.Encode(img, i == 0)
		elapsed := time.Since(t0)
		if err != nil {
			t.Fatalf("Encode frame %d: %v", i, err)
		}
		r := frameResult{ms: float64(elapsed.Nanoseconds()) / 1e6, aus: len(aus)}
		for _, au := range aus {
			stream = append(stream, au...)
			r.bytes += len(au)
			types := nalTypes(au)
			if len(r.nalTypes) == 0 {
				r.nalTypes = types
			}
			for _, nt := range types {
				if nt == 5 {
					r.key = true
				}
			}
		}
		results = append(results, r)
	}
	return stream, results, time.Since(start)
}

// paintDesktop fills an RGBA image with something resembling a desktop: a
// gradient, high-frequency detail, and window-like blocks. Flat colours would
// make the encoder look far faster (and the bitrate far lower) than reality.
func paintDesktop(img *image.RGBA) {
	w, h := img.Rect.Dx(), img.Rect.Dy()
	for y := 0; y < h; y++ {
		row := img.Pix[y*img.Stride:]
		for x := 0; x < w; x++ {
			// Gradient background with a fine checker for high-frequency content.
			r := uint8(24 + x*60/w)
			g := uint8(28 + y*50/h)
			b := uint8(40 + ((x/8+y/8)&1)*24)
			if (x/64+y/64)&1 == 0 {
				b += 16
			}
			row[x*4+0] = r
			row[x*4+1] = g
			row[x*4+2] = b
			row[x*4+3] = 255
		}
	}
	// Window chrome and "text" blocks.
	for i := 0; i < 40; i++ {
		x0 := (i*271 + 40) % w
		y0 := (i*167 + 60) % h
		drawRect(img, x0, y0, 220, 140, color.RGBA{32, 34, 38, 255})
		drawRect(img, x0, y0, 220, 22, color.RGBA{62, 66, 74, 255})
		for line := 0; line < 8; line++ {
			drawRect(img, x0+12, y0+34+line*12, 60+((i+line)*37)%140, 6, color.RGBA{180, 190, 200, 255})
		}
	}
}

// animate draws the per-frame movers: a scrolling stripe band and a widget
// bouncing diagonally. Content keeps changing, which is what makes the encoder
// work and the bitrate realistic.
func animate(img *image.RGBA, frame int) {
	w := img.Rect.Dx()
	h := img.Rect.Dy()

	// Scrolling "terminal" band: 48 rows sliding upwards.
	bandY := (frame * 24) % (h - 48)
	for row := 0; row < 48; row++ {
		y := bandY + row
		if y < 0 || y >= h {
			continue
		}
		pix := img.Pix[y*img.Stride:]
		for x := 0; x < w; x++ {
			if (x+frame*6+row*8)%32 < 12 {
				pix[x*4+0], pix[x*4+1], pix[x*4+2] = 210, 230, 200
			} else {
				pix[x*4+0], pix[x*4+1], pix[x*4+2] = 18, 26, 20
			}
		}
	}

	// A widget sliding from the top-left to the bottom-right corner and back.
	span := w - 260
	if span <= 0 {
		span = 1
	}
	x0 := (frame * 9) % span
	y0 := (frame * 5) % (h - 180)
	drawRect(img, x0, y0, 260, 180, color.RGBA{240, 120, 40, 255})
	drawRect(img, x0+10, y0+10, 240, 30, color.RGBA{255, 255, 255, 255})
	drawRect(img, x0+10, y0+50, 180, 10, color.RGBA{30, 30, 30, 255})
}

// drawRect fills a rectangle, clipped to the image.
func drawRect(img *image.RGBA, x0, y0, w, h int, c color.RGBA) {
	r := image.Rect(x0, y0, x0+w, y0+h).Intersect(img.Rect)
	for y := r.Min.Y; y < r.Max.Y; y++ {
		row := img.Pix[img.PixOffset(r.Min.X, y):]
		for x := 0; x < r.Dx(); x++ {
			row[x*4+0] = c.R
			row[x*4+1] = c.G
			row[x*4+2] = c.B
			row[x*4+3] = c.A
		}
	}
}

// nalTypes lists the NAL unit types in an Annex-B access unit.
func nalTypes(au []byte) []int {
	nals, ok := splitAnnexB(au)
	if !ok {
		return nil
	}
	types := make([]int, 0, len(nals))
	for _, nal := range nals {
		if len(nal) == 0 {
			continue
		}
		types = append(types, int(nal[0]&0x1f))
	}
	return types
}

func typesString(types []int) string {
	parts := make([]string, len(types))
	for i, t := range types {
		parts[i] = fmt.Sprintf("%d", t)
	}
	return strings.Join(parts, ",")
}

// report prints the timing distribution the task asks for.
func report(t *testing.T, cfg Config, results []frameResult, wall time.Duration) {
	t.Helper()

	var ms []float64
	var bytes int
	var aus int
	var keyFrames []int
	for i, r := range results {
		ms = append(ms, r.ms)
		bytes += r.bytes
		aus += r.aus
		if r.key {
			keyFrames = append(keyFrames, i)
		}
	}
	if len(ms) == 0 {
		t.Fatal("no frames were encoded")
	}

	sorted := append([]float64(nil), ms...)
	sort.Float64s(sorted)
	sum := 0.0
	for _, v := range ms {
		sum += v
	}
	avg := sum / float64(len(ms))
	p50 := sorted[len(sorted)/2]
	p95 := sorted[int(float64(len(sorted))*0.95)]
	max := sorted[len(sorted)-1]
	min := sorted[0]

	// Steady state: drop the first 10 frames, which include pipeline fill.
	steady := 0.0
	steadyN := 0
	for i, v := range ms {
		if i >= 10 {
			steady += v
			steadyN++
		}
	}

	t.Logf("")
	t.Logf("=== %dx%d @ %d fps, %d kb/s, %d frames ===", cfg.Width, cfg.Height, cfg.FPS, cfg.Bitrate/1000, len(ms))
	t.Logf("per-frame Encode(): avg %.2f ms | min %.2f | p50 %.2f | p95 %.2f | max %.2f ms", avg, min, p50, p95, max)
	if steadyN > 0 {
		t.Logf("steady state (frames 10..): avg %.2f ms", steady/float64(steadyN))
	}
	t.Logf("first frame (pipeline fill + async unlock): %.2f ms", ms[0])
	t.Logf("measured fps: %.1f from the mean Encode time, %.1f wall clock (frame painting included)", 1000.0/avg, float64(len(ms))/wall.Seconds())
	t.Logf("access units: %d from %d frames (pipeline depth %d)", aus, len(ms), len(ms)-aus)
	if aus > 0 {
		t.Logf("average AU size: %.1f bytes (%.2f Mbit/s at %d fps)", float64(bytes)/float64(aus), float64(bytes)*8*float64(cfg.FPS)/float64(aus)/1e6, cfg.FPS)
	}
	t.Logf("total stream: %d bytes", bytes)

	if len(keyFrames) > 0 {
		t.Logf("key frames at: %v (frame 0 is an IDR: %v)", keyFrames, keyFrames[0] == 0)
	} else {
		t.Logf("WARNING: no key frame detected in the whole run")
	}
	for i := 0; i < len(results) && i < 3; i++ {
		t.Logf("frame %d: %d AU(s), NAL types [%s]", i, results[i].aus, typesString(results[i].nalTypes))
	}
}

// verifyDecodable writes the Annex-B stream to a temporary file and, when
// ffprobe/ffmpeg are installed, checks that it really is decodable H.264.
func verifyDecodable(t *testing.T, stream []byte, cfg Config, frames int) {
	t.Helper()
	if len(stream) == 0 {
		t.Fatal("encoder produced an empty stream")
	}
	// ZVIEWER_TEST_H264_OUT keeps the bitstream for eyeballing it afterwards.
	dir := t.TempDir()
	if out := os.Getenv(testEnvVar + "_OUT"); out != "" {
		if err := os.MkdirAll(out, 0o777); err == nil {
			dir = out
		}
	}
	path := filepath.Join(dir, fmt.Sprintf("h264enc-test-%dx%d.h264", cfg.Width, cfg.Height))
	if err := os.WriteFile(path, stream, 0o600); err != nil {
		t.Fatalf("writing %s: %v", path, err)
	}
	t.Logf("wrote %s (%d bytes)", path, len(stream))

	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Logf("ffprobe not found in PATH: skipping decode validation")
		return
	}
	cmd := exec.Command(ffprobe,
		"-v", "error",
		"-select_streams", "v:0",
		"-count_frames",
		"-show_entries", "stream=codec_name,profile,width,height,pix_fmt,avg_frame_rate,nb_read_frames",
		"-of", "default=noprint_wrappers=1",
		path)
	out, err := cmd.CombinedOutput()
	t.Logf("ffprobe:\n%s", strings.TrimRight(string(out), "\r\n"))
	if err != nil {
		t.Errorf("ffprobe rejected the stream: %v", err)
	}
	if !strings.Contains(string(out), "codec_name=h264") {
		t.Errorf("ffprobe did not report h264")
	}
	for _, want := range []string{
		fmt.Sprintf("width=%d", cfg.Width),
		fmt.Sprintf("height=%d", cfg.Height),
		fmt.Sprintf("nb_read_frames=%d", frames),
	} {
		if !strings.Contains(string(out), want) {
			t.Errorf("ffprobe output missing %q", want)
		}
	}

	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Logf("ffmpeg not found in PATH: skipping full decode pass")
		return
	}
	// A full software decode is the real proof: any malformed access unit shows
	// up here as an error line.
	cmd = exec.Command(ffmpeg, "-v", "error", "-i", path, "-f", "null", "-")
	out, err = cmd.CombinedOutput()
	if err != nil {
		t.Errorf("ffmpeg failed to decode the stream: %v\n%s", err, out)
	} else if len(strings.TrimSpace(string(out))) > 0 {
		t.Errorf("ffmpeg reported decode errors:\n%s", out)
	} else {
		t.Logf("ffmpeg decoded all %d frames without a single error", frames)
	}
}

// TestH264Encoder is the main benchmark: 1080p60 at 8 Mbit/s for 300 frames.
func TestH264Encoder(t *testing.T) {
	skipUnlessEnabled(t)

	cfg := Config{Width: 1920, Height: 1080, FPS: 60, Bitrate: 8_000_000}
	enc, err := Open(cfg)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() {
		if err := enc.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}()

	t.Logf("MFT name        : %q", enc.Name())
	t.Logf("hardware        : %v (enumerated with MFT_ENUM_FLAG_HARDWARE)", enc.Hardware())
	t.Logf("hardware vendor : %q", enc.vendor)
	t.Logf("hardware URL    : %q", enc.hardwareURL)
	t.Logf("async MFT       : %v (unlocked via MF_TRANSFORM_ASYNC_UNLOCK)", enc.async)
	t.Logf("input format    : %s", formatName(enc.inputARGB))
	t.Logf("GOP             : %d", enc.gop)
	t.Logf("sequence header : %d bytes of SPS/PPS", len(enc.sequenceHeader))
	for _, s := range enc.tuning {
		t.Logf("codec setting   : %s", s)
	}

	if in, err := enc.inputStreamInfo(); err == nil {
		t.Logf("input stream info : flags=0x%03X cbSize=%d align=%d", in.Flags, in.Size, in.Alignment)
	}
	if out, err := enc.outputStreamInfo(); err == nil {
		t.Logf("output stream info: flags=0x%03X cbSize=%d align=%d (providesSamples=%v)", out.Flags, out.Size, out.Alignment, out.Flags&mftOutputStreamProvidesSamples != 0)
	}

	stream, results, wall := runEncode(t, enc, cfg, 300)
	report(t, cfg, results, wall)

	// Conversion cost on its own, so the report can separate CPU colour
	// conversion from the encoder's own work.
	benchConversion(t, cfg, enc.inputARGB)
	verifyDecodable(t, stream, cfg, 300)
}

// TestH264Resolutions measures the two sizes the capture pipeline uses.
func TestH264Resolutions(t *testing.T) {
	skipUnlessEnabled(t)

	for _, size := range []struct{ w, h int }{{1280, 720}, {1920, 1080}} {
		cfg := Config{Width: size.w, Height: size.h, FPS: 60, Bitrate: 8_000_000}
		if size.w == 1280 {
			cfg.Bitrate = 4_000_000
		}
		enc, err := Open(cfg)
		if err != nil {
			t.Fatalf("Open %dx%d: %v", size.w, size.h, err)
		}
		t.Logf("MFT for %dx%d: %q (hardware=%v, input=%s)", size.w, size.h, enc.Name(), enc.Hardware(), formatName(enc.inputARGB))

		_, results, wall := runEncode(t, enc, cfg, 120)
		report(t, cfg, results, wall)
		benchConversion(t, cfg, enc.inputARGB)
		if err := enc.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}
}

// benchConversion times the RGBA -> NV12 (or RGBA -> BGRA) conversion alone over
// a scratch buffer, to show how much of the per-frame cost is not the encoder.
func benchConversion(t *testing.T, cfg Config, argb bool) {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, cfg.Width, cfg.Height))
	paintDesktop(img)

	size := cfg.Width * cfg.Height * 3 / 2
	if argb {
		size = cfg.Width * cfg.Height * 4
	}
	dst := make([]byte, size)

	timeIt := func(fn func([]byte, *image.RGBA)) float64 {
		const iterations = 30
		start := time.Now()
		for i := 0; i < iterations; i++ {
			fn(dst, img)
		}
		return float64(time.Since(start).Nanoseconds()) / 1e6 / iterations
	}

	if argb {
		t.Logf("RGBA -> BGRA conversion alone: %.2f ms/frame (%dx%d)", timeIt(rgbaToBGRA), cfg.Width, cfg.Height)
		return
	}
	// Encode uses the banded, multi-core version; the single-core number is
	// reported next to it because that is what a 1-core machine would pay.
	parallel := timeIt(convertNV12Parallel)
	serial := timeIt(rgbaToNV12)
	t.Logf("RGBA -> NV12 conversion alone: %.2f ms/frame on %d cores, %.2f ms on one core (%dx%d)",
		parallel, runtime.GOMAXPROCS(0), serial, cfg.Width, cfg.Height)
}
// TestNV12Conversion checks the hand-written converter against a plain
// reference implementation over random pixels, including a sub-image (non-zero
// Rect origin and a stride wider than the image), which is the case most likely
// to break with raw pointer arithmetic.
func TestNV12Conversion(t *testing.T) {
	skipUnlessEnabled(t)

	const w, h = 322, 118
	canvas := image.NewRGBA(image.Rect(0, 0, w+64, h+40))
	rnd := rand.New(rand.NewSource(42))
	for i := range canvas.Pix {
		canvas.Pix[i] = byte(rnd.Intn(256))
	}
	img := canvas.SubImage(image.Rect(17, 9, 17+w, 9+h)).(*image.RGBA)

	got := make([]byte, w*h*3/2)
	rgbaToNV12(got, img)
	want := referenceNV12(img)
	if !bytes.Equal(got, want) {
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("NV12 mismatch at byte %d: got %d, want %d", i, got[i], want[i])
			}
		}
		t.Fatal("NV12 mismatch")
	}

	// The BGRA path is a pure channel swap: check every corner and the centre.
	bgra := make([]byte, w*h*4)
	rgbaToBGRA(bgra, img)
	for _, p := range [][2]int{{0, 0}, {w - 1, 0}, {0, h - 1}, {w - 1, h - 1}, {w / 2, h / 2}} {
		sx, sy := p[0], p[1]
		si := img.PixOffset(img.Rect.Min.X+sx, img.Rect.Min.Y+sy)
		di := (sy*w + sx) * 4
		if bgra[di+0] != img.Pix[si+2] || bgra[di+1] != img.Pix[si+1] || bgra[di+2] != img.Pix[si+0] || bgra[di+3] != img.Pix[si+3] {
			t.Fatalf("BGRA mismatch at %d,%d: got %v want [%d %d %d %d]",
				sx, sy, bgra[di:di+4], img.Pix[si+2], img.Pix[si+1], img.Pix[si+0], img.Pix[si+3])
		}
	}
	t.Logf("NV12/BGRA conversion matches the reference on a %dx%d sub-image", w, h)
}

// referenceNV12 is the obvious, slow implementation of the same BT.709
// limited-range conversion, used as the oracle above.
func referenceNV12(img *image.RGBA) []byte {
	w, h := img.Rect.Dx(), img.Rect.Dy()
	dst := make([]byte, w*h*3/2)
	clamp := func(v int) byte {
		if v < 0 {
			return 0
		}
		if v > 255 {
			return 255
		}
		return byte(v)
	}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			i := img.PixOffset(img.Rect.Min.X+x, img.Rect.Min.Y+y)
			r := int(img.Pix[i])
			g := int(img.Pix[i+1])
			b := int(img.Pix[i+2])
			dst[y*w+x] = clamp((47*r+157*g+16*b+128)>>8 + 16)
		}
	}
	for y := 0; y < h; y += 2 {
		for x := 0; x < w; x += 2 {
			var rs, gs, bs int
			for dy := 0; dy < 2; dy++ {
				for dx := 0; dx < 2; dx++ {
					i := img.PixOffset(img.Rect.Min.X+x+dx, img.Rect.Min.Y+y+dy)
					rs += int(img.Pix[i])
					gs += int(img.Pix[i+1])
					bs += int(img.Pix[i+2])
				}
			}
			r, g, b := rs/4, gs/4, bs/4
			u := clamp((-26*r-87*g+113*b+128)>>8 + 128)
			v := clamp((112*r-102*g-10*b+128)>>8 + 128)
			o := w*h + (y/2)*w + x
			dst[o] = u
			dst[o+1] = v
		}
	}
	return dst
}

// BenchmarkRGBAtoNV12 measures the conversion on its own:
//
//	go test ./internal/h264enc/ -bench RGBAtoNV12 -benchtime 3s -run XXX
func BenchmarkRGBAtoNV12(b *testing.B) {
	for _, size := range []struct{ w, h int }{{1280, 720}, {1920, 1080}} {
		img := image.NewRGBA(image.Rect(0, 0, size.w, size.h))
		paintDesktop(img)
		dst := make([]byte, size.w*size.h*3/2)
		for _, variant := range []struct {
			name string
			fn   func([]byte, *image.RGBA)
		}{
			{"serial", rgbaToNV12},
			{"parallel", convertNV12Parallel},
		} {
			b.Run(fmt.Sprintf("%s/%dx%d", variant.name, size.w, size.h), func(b *testing.B) {
				b.SetBytes(int64(len(dst)))
				for i := 0; i < b.N; i++ {
					variant.fn(dst, img)
				}
			})
		}
	}
}
