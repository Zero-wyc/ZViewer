//go:build windows && amd64

package shareaudio

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// TestProbeToneExclude 端到端验证 QPC 对齐是否真的能减掉声音：
// 自己在测试进程里循环播一个 440Hz 单音（音频会话归属本进程），
// 然后排除自己的 pid。残差必须接近 0；如果又退回「重音」，
// 这里的比值会 ≥1（比原声还响）。
//   ZVIEWER_TEST_TONE=1 go test -run TestProbeToneExclude -v
func TestProbeToneExclude(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_TONE") != "1" {
		t.Skip("set ZVIEWER_TEST_TONE=1")
	}
	wav := filepath.Join(t.TempDir(), "tone.wav")
	if err := writeToneWav(wav, 440, time.Second); err != nil {
		t.Fatalf("write wav: %v", err)
	}
	ps, err := windows.UTF16PtrFromString(wav)
	if err != nil {
		t.Fatalf("utf16: %v", err)
	}
	const sndFilename, sndAsync, sndLoop, sndNodefault = 0x00020000, 0x0001, 0x0008, 0x0002
	playSound := windows.NewLazySystemDLL("winmm.dll").NewProc("PlaySoundW")
	if r, _, e := playSound.Call(uintptr(unsafe.Pointer(ps)), 0, sndFilename|sndAsync|sndLoop|sndNodefault); r == 0 {
		t.Fatalf("PlaySoundW failed: %v", e)
	}
	defer playSound.Call(0, 0, 0)
	time.Sleep(500 * time.Millisecond) // 让音频引擎把会话建起来

	self := []uint32{uint32(os.Getpid())}
	// 再拉一个安静进程凑成两棵根树，强制走「相减」路径；
	// 单个 pid 走的是 WASAPI 原生 exclude-tree，不走混音。
	other := findQuietPid(t, self[0])
	both := []uint32{self[0], other}
	base := captureRMS(t, "system", nil, 2500*time.Millisecond)
	native := captureRMS(t, "exclude-process", self, 3*time.Second)
	includeSelf := captureRMS(t, "process", self, 3*time.Second)
	t.Logf("include(self)=%.1f  （若≈system 说明这是本进程的音频）", includeSelf)
	multi := captureRMS(t, "exclude-process", both, 4*time.Second)
	t.Logf("tone system=%.1f nativeExclude=%.1f multiExclude=%.1f ratios native=%.3f multi=%.3f", base, native, multi, native/base, multi/base)
	if multi/base > 0.2 {
		t.Fatalf("相减后仍有 %.0f%% 能量残留（1.0 以上=重音）", 100*multi/base)
	}
}


// TestProbeAlignOffset 直接测「系统」与「本进程」两路的样本对齐：
// 同一个时钟、同一个 tone，QPC 对齐后 d 应该≈0 且残差≈0。
// 如果 d=0 时残差很大、最佳 d 却很远，说明 QPC 时间轴不可信或者增益不一致。
//   ZVIEWER_TEST_TONE=1 ZV_ALIGN=1 go test -run TestProbeAlignOffset -v
func TestProbeAlignOffset(t *testing.T) {
	if os.Getenv("ZV_ALIGN") != "1" {
		t.Skip("set ZV_ALIGN=1")
	}
	wav := filepath.Join(os.TempDir(), "tone-align.wav")
	noise := os.Getenv("ZV_ALIGN_NOISE") == "1"
	if noise {
		if err := writeNoiseWav(wav, 2*time.Second); err != nil {
			t.Fatalf("write wav: %v", err)
		}
	} else if err := writeToneWav(wav, 440, 2*time.Second); err != nil {
		t.Fatalf("write wav: %v", err)
	}
	ps, _ := windows.UTF16PtrFromString(wav)
	const sndFilename, sndAsync, sndLoop, sndNodefault = 0x00020000, 0x0001, 0x0008, 0x0002
	playSound := windows.NewLazySystemDLL("winmm.dll").NewProc("PlaySoundW")
	if r, _, e := playSound.Call(uintptr(unsafe.Pointer(ps)), 0, sndFilename|sndAsync|sndLoop|sndNodefault); r == 0 {
		t.Fatalf("PlaySoundW: %v", e)
	}
	defer playSound.Call(0, 0, 0)
	time.Sleep(400 * time.Millisecond)

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE); failed(hr) {
		t.Fatalf("CoInitializeEx: %#x", hr)
	}
	defer coUninitialize.Call()
	clock := &mixClock{}
	sys, err := newMixSource()
	if err != nil {
		t.Fatalf("system source: %v", err)
	}
	sys.clock = clock
	var src *mixSource
	if os.Getenv("ZV_ALIGN_SYS2") == "1" {
		// 对照实验：两路都是系统环回。如果这两路都不能抵消，
		// 说明问题在采集/时间轴管线；如果能抵消，说明进程环回与系统环回的内容本身不同。
		src, err = newMixSource()
	} else {
		src, err = newProcessMixSource(uint32(os.Getpid()))
	}
	if err != nil {
		t.Fatalf("second source: %v", err)
	}
	if os.Getenv("ZV_ALIGN_APPEND") == "1" {
		src.appendOnly = true
	}
	src.clock = clock
	for _, s := range []*mixSource{sys, src} {
		if err := startMixSource(s); err != nil {
			t.Fatalf("%s start: %v", s.label, err)
		}
	}
	for _, s := range []*mixSource{sys, src} {
		var wf *waveFormatEx
		hr := callCOM(unsafe.Pointer(s.client), 8, uintptr(unsafe.Pointer(&wf)))
		if failed(hr) || wf == nil {
			t.Logf("%s GetMixFormat: hr=%#x", s.label, hr)
			continue
		}
		t.Logf("%s mixformat tag=%d ch=%d rate=%d bits=%d block=%d", s.label, wf.FormatTag, wf.Channels, wf.SamplesPerSec, wf.BitsPerSample, wf.BlockAlign)
	}
	deadline := time.Now().Add(2500 * time.Millisecond)
	for time.Now().Before(deadline) {
		for _, s := range []*mixSource{sys, src} {
			if r, _, _ := waitForSingleObject.Call(s.event, 20); r == uintptr(windows.WAIT_OBJECT_0) {
				drain(s)
			}
		}
	}
	for _, s := range []*mixSource{sys, src} {
		callCOM(unsafe.Pointer(s.client), 11)
	}
	// 取两路都覆盖的最后 0.4 秒做残差分析
	end := sys.end
	if src.end < end {
		end = src.end
	}
	start := end - 19200
	if start < 0 || start < sys.base || start < src.base {
		t.Fatalf("not enough data: sys=%d..%d src=%d..%d", sys.base, sys.end, src.base, src.end)
	}
	baseErr := sys.energy(start, 19200) / 19200
	t.Logf("sysRms=%.1f zcr=%.3f  srcRms=%.1f zcr=%.3f", math.Sqrt(baseErr), zcr(sys, start, 19200), math.Sqrt(src.energy(start, 19200)/19200), zcr(src, start, 19200))
	for _, s := range []*mixSource{sys, src} {
		var sum, sq, mn, mx float64
		n := int64(0)
		for i := int64(0); i < s.end-s.base && i < 48000; i++ {
			l, _, ok := s.sample(s.base + i)
			if !ok {
				continue
			}
			v := float64(l)
			sum += v
			sq += v * v
			if n == 0 || v < mn {
				mn = v
			}
			if n == 0 || v > mx {
				mx = v
			}
			n++
		}
		if n == 0 {
			continue
		}
		mean := sum / float64(n)
		var r1n, r1d float64
		for i := int64(0); i < 40000; i++ {
			a, _, ok1 := s.sample(s.base + i)
			b, _, ok2 := s.sample(s.base + i + 1)
			if !ok1 || !ok2 {
				continue
			}
			r1n += float64(a) * float64(b)
			r1d += float64(a) * float64(a)
		}
		r1 := 0.0
		if r1d > 0 {
			r1 = r1n / r1d
		}
		t.Logf("%s span=%d frames(%.3fs @48k) n=%d mean=%.0f rms=%.0f min=%.0f max=%.0f r1=%.3f", s.label, s.end-s.base, float64(s.end-s.base)/48000, n, mean, math.Sqrt(sq/float64(n)), mn, mx, r1)
	}
	if d, g, ok := estimateTransfer(sys, src); ok {
		t.Logf("estimateTransfer d=%d gain=%.3f ok", d, g)
		var sum float64
		var n int64
		for i := int64(0); i < 19200; i++ {
			l, r, ok1 := sys.sample(start + i)
			sl, sr, ok2 := src.sample(start + i + d)
			if !ok1 || !ok2 {
				continue
			}
			dl := float64(l) - g*float64(sl)
			dr := float64(r) - g*float64(sr)
			sum += dl*dl + dr*dr
			n++
		}
		if n > 0 {
			t.Logf("estimate ratio=%.4f", math.Sqrt(sum/float64(n))/math.Sqrt(baseErr))
		}
	} else {
		t.Logf("estimateTransfer: no couple")
	}
	{
		bestC, bestCD := 0.0, int64(0)
		bestG := 1.0
		for d := int64(-20000); d <= 20000; d += 8 {
			var sxy, exx, syy float64
			var n int64
			for i := int64(0); i < 19200; i += 4 {
				l, _, ok := sys.sample(start + i)
				sl, _, ok2 := src.sample(start + i + d)
				if !ok || !ok2 {
					continue
				}
				sxy += float64(l) * float64(sl)
				exx += float64(l) * float64(l)
				syy += float64(sl) * float64(sl)
				n++
			}
			if n < 2000 {
				continue
			}
			if den := math.Sqrt(exx * syy); den > 0 {
				if c := sxy / den; c > bestC {
					bestC, bestCD, bestG = c, d, sxy/syy
				}
			}
		}
		t.Logf("corr bestC=%.3f d=%d gain=%.3f", bestC, bestCD, bestG)
	}
	bestD, bestErr := int64(0), math.Inf(1)
	for d := int64(-120000); d <= 120000; d += 8 {
		var sum float64
		var n int64
		for i := int64(0); i < 19200; i += 4 {
			l, r, ok := sys.sample(start + i)
			if !ok {
				continue
			}
			sl, sr, ok2 := src.sample(start + i + d)
			if !ok2 {
				continue
			}
			dl, dr := float64(l-sl), float64(r-sr)
			sum += dl*dl + dr*dr
			n++
		}
		if n < 1000 {
			continue
		}
		if e := sum / float64(n); e < bestErr {
			bestErr, bestD = e, d
		}
	}
	zeroErr := 0.0
	{
		var sum float64
		var n int64
		for i := int64(0); i < 19200; i++ {
			l, r, ok := sys.sample(start + i)
			if !ok {
				continue
			}
			sl, sr, ok2 := src.sample(start + i)
			if !ok2 {
				continue
			}
			dl, dr := float64(l-sl), float64(r-sr)
			sum += dl*dl + dr*dr
			n++
		}
		zeroErr = sum / float64(n)
	}
	t.Logf("bestD=%d bestRatio=%.4f zeroRatio=%.4f", bestD, math.Sqrt(bestErr)/math.Sqrt(baseErr), math.Sqrt(zeroErr)/math.Sqrt(baseErr))
	// 分段看偏移是否漂移：三个窗口各自求一次最佳延迟
	for _, seg := range []int64{0, 48000, 96000} {
		s := start - seg
		if s < sys.base || s < src.base || s+8000 > end {
			continue
		}
		bd, be, be0 := int64(0), math.Inf(1), 0.0
		e0 := sys.energy(s, 8000) / 8000
		for d := int64(-6000); d <= 6000; d++ {
			var sum float64
			var n int64
			for i := int64(0); i < 8000; i += 2 {
				l, r, ok := sys.sample(s + i)
				if !ok {
					continue
				}
				sl, sr, ok2 := src.sample(s + i + d)
				if !ok2 {
					continue
				}
				dl, dr := float64(l-sl), float64(r-sr)
				sum += dl*dl + dr*dr
				n++
			}
			if n < 500 {
				continue
			}
			if e := sum / float64(n); e < be {
				be, bd = e, d
			}
		}
		{ // d=0 的残差
			var sum float64
			var n int64
			for i := int64(0); i < 8000; i += 2 {
				l, r, ok := sys.sample(s + i)
				if !ok {
					continue
				}
				sl, sr, ok2 := src.sample(s + i)
				if !ok2 {
					continue
				}
				dl, dr := float64(l-sl), float64(r-sr)
				sum += dl*dl + dr*dr
				n++
			}
			be0 = sum / float64(n)
		}
		t.Logf("seg@%d bestD=%d bestRatio=%.3f zeroRatio=%.3f", seg, bd, math.Sqrt(be)/math.Sqrt(e0), math.Sqrt(be0)/math.Sqrt(e0))
	}
}

// findQuietPid 找一个活着、但不发声的进程（用于把「排除列表」凑成两棵根树）。
func findQuietPid(t *testing.T, not uint32) uint32 {
	t.Helper()
	for _, pid := range []uint32{uint32(os.Getppid()), 4, 0} {
		if pid != 0 && pid != not && processAlive(pid) {
			return pid
		}
	}
	t.Fatalf("no quiet pid found")
	return 0
}

// zcr 返回过零率近似值（相邻样本变号的比例）。440Hz 正弦应≈0.02，
// 而把 float32 当 int16 读出来的垃圾数据≈0.5。
func zcr(s *mixSource, start, frames int64) float64 {
	var cross, n int64
	prev := int32(0)
	for i := int64(0); i < frames; i++ {
		l, _, ok := s.sample(start + i)
		if !ok {
			continue
		}
		if n > 0 && (l >= 0) != (prev >= 0) {
			cross++
		}
		prev = l
		n++
	}
	if n == 0 {
		return 0
	}
	return float64(cross) / float64(n)
}

// writeNoiseWav 生成白噪声 WAV：没有周期性，互相关只有唯一的峰，
// 用来区分「对齐算错」和「音乐/单音本身有周期导致的多解」。
func writeNoiseWav(path string, dur time.Duration) error {
	const rate = 48000
	n := int(dur.Seconds() * rate)
	data := make([]byte, n*2)
	seed := uint32(12345)
	for i := 0; i < n; i++ {
		seed = seed*1664525 + 1013904223
		v := int16(int32(seed>>16) - 32768)
		v = v / 2
		binary.LittleEndian.PutUint16(data[i*2:], uint16(v))
	}
	return writeWavFile(path, rate, data)
}

// writeToneWav 生成 16bit/48kHz 单声道正弦波。
func writeToneWav(path string, hz float64, dur time.Duration) error {
	const rate = 48000
	n := int(dur.Seconds() * rate)
	data := make([]byte, n*2)
	for i := 0; i < n; i++ {
		v := int16(0.4 * 32767 * math.Sin(2*math.Pi*hz*float64(i)/rate))
		binary.LittleEndian.PutUint16(data[i*2:], uint16(v))
	}
	return writeWavFile(path, rate, data)
}

func writeWavFile(path string, rate int, data []byte) error {
	buf := make([]byte, 0, 44+len(data))
	put := func(v any) { var b [4]byte; binary.LittleEndian.PutUint32(b[:], uint32(v.(int))); buf = append(buf, b[:]...) }
	buf = append(buf, "RIFF"...)
	put(36 + len(data))
	buf = append(buf, "WAVEfmt "...)
	put(16)
	var b2 [2]byte
	binary.LittleEndian.PutUint16(b2[:], 1)
	buf = append(buf, b2[:]...)
	binary.LittleEndian.PutUint16(b2[:], 1)
	buf = append(buf, b2[:]...)
	put(rate)
	put(rate * 2)
	binary.LittleEndian.PutUint16(b2[:], 2)
	buf = append(buf, b2[:]...)
	binary.LittleEndian.PutUint16(b2[:], 16)
	buf = append(buf, b2[:]...)
	buf = append(buf, "data"...)
	put(len(data))
	buf = append(buf, data...)
	return os.WriteFile(path, buf, 0o644)
}

// 临时探针：用真实播放中的程序验证排除是否生效。
// ZVIEWER_TEST_SUBTRACT=1 ZV_PROBE_PIDS="23572,21964" go test -run TestProbeLiveExclude
func TestProbeLiveExclude(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_SUBTRACT") != "1" {
		t.Skip("set ZVIEWER_TEST_SUBTRACT=1")
	}
	var pids []uint32
	for _, part := range strings.Split(os.Getenv("ZV_PROBE_PIDS"), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		v, err := strconv.Atoi(part)
		if err != nil {
			t.Fatalf("bad pid %q", part)
		}
		pids = append(pids, uint32(v))
	}
	base := captureRMS(t, "system", nil, 3*time.Second)
	got := captureRMS(t, "exclude-process", pids, 5*time.Second)
	// single 只测第一个还活着的 pid：列表里带已退出的 pid 时 Capture 会直接报错，
	// 那是探针选样的问题，不是引擎的问题。
	var first []uint32
	for _, pid := range pids {
		if processAlive(pid) {
			first = []uint32{pid}
			break
		}
	}
	if len(first) == 0 {
		t.Fatalf("no live pid in %v", pids)
	}
	single := captureRMS(t, "exclude-process", first, 4*time.Second)
	t.Logf("pids=%v system=%.1f multi=%.1f single=%.1f ratios multi=%.3f single=%.3f", pids, base, got, single, got/base, single/base)
}

// TestProbeSessionExclude 验证「会话混音」路径：排除自己后，自己播的噪声应当消失，
// 剩下的只有环境里别的应用的声音。
func TestProbeSessionExclude(t *testing.T) {
	if os.Getenv("ZV_SESSION") != "1" {
		t.Skip("set ZV_SESSION=1")
	}
	wav := filepath.Join(os.TempDir(), "tone-session.wav")
	if err := writeToneWav(wav, 1000, 3*time.Second); err != nil {
		t.Fatalf("write tone: %v", err)
	}
	ps, _ := windows.UTF16PtrFromString(wav)
	const sndFilename, sndAsync, sndLoop, sndNodefault = 0x00020000, 0x0001, 0x0008, 0x0002
	playSound := windows.NewLazySystemDLL("winmm.dll").NewProc("PlaySoundW")
	if r, _, e := playSound.Call(uintptr(unsafe.Pointer(ps)), 0, sndFilename|sndAsync|sndLoop|sndNodefault); r == 0 {
		t.Fatalf("PlaySoundW: %v", e)
	}
	defer playSound.Call(0, 0, 0)
	time.Sleep(300 * time.Millisecond)
	set := treePidSet([]uint32{uint32(os.Getpid())})
	t.Logf("self=%d sessions=%v excludedSet=%v", os.Getpid(), sessionPids(), set)
	var sysPCM []byte
	ctxS, cancelS := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelS()
	_ = captureSessionExclude(ctxS, []uint32{888888}, nil, func(chunk []byte) { sysPCM = append(sysPCM, chunk...) })
	base := 0.0
	if len(sysPCM) > 48000*4 {
		base = rms(sysPCM[48000*4:])
	}

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	var collected []byte
	err := captureSessionExclude(ctx, []uint32{uint32(os.Getpid())}, nil, func(chunk []byte) {
		collected = append(collected, chunk...)
	})
	if err != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
		t.Fatalf("session exclude: %v", err)
	}
	const skipBytes = 48000 * 4 * 2 // 前 2 秒可能还没混进来
	if len(collected) <= skipBytes {
		t.Fatalf("session exclude produced %d bytes", len(collected))
	}
	got := rms(collected[skipBytes:])

	// 对照：排除一个不存在的进程 = 把自己也采进来，应当接近 system（只差系统提示音）
	ctx2, cancel2 := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel2()
	var all []byte
	_ = captureSessionExclude(ctx2, []uint32{888888}, nil, func(chunk []byte) {
		all = append(all, chunk...)
	})
	gotAll := 0.0
	if len(all) > skipBytes {
		gotAll = rms(all[skipBytes:])
	}
	band := func(pcm []byte) float64 { return goertzel(pcm, 1000) }
	t.Logf("system RMS=%.1f tone=%.3f | exclude(self) RMS=%.1f tone=%.3f | exclude(none) RMS=%.1f tone=%.3f",
		base, band(sysPCM[48000*4:]), got, band(collected[skipBytes:]), gotAll, band(all[skipBytes:]))
}

// goertzel 返回 pcm 里 targetHz 分量的幅度（单频检测，比 RMS 更能分辨「某个音还在不在」）。
func goertzel(pcm []byte, targetHz float64) float64 {
	n := len(pcm) / 4
	if n < 4800 {
		return 0
	}
	const fs = 48000.0
	w := 2 * math.Pi * targetHz / fs
	c := 2 * math.Cos(w)
	var s1, s2 float64
	for i := 0; i < n; i++ {
		v := float64(int16(binary.LittleEndian.Uint16(pcm[i*4:])))
		s0 := v + c*s1 - s2
		s2, s1 = s1, s0
	}
	power := s1*s1 + s2*s2 - c*s1*s2
	return math.Sqrt(power) / float64(n) * 2
}

func TestProbeSilence(t *testing.T) {
	if os.Getenv("ZV_SILENCE") != "1" {
		t.Skip("set ZV_SILENCE=1")
	}
	t.Logf("system idle RMS=%.1f", captureRMS(t, "system", nil, 2*time.Second))
}

func TestProbeCollapse(t *testing.T) {
	list := []uint32{1804, 1888, 2756, 3688, 3692, 5784, 6420, 8456, 11312, 12100, 12536, 17340, 18128, 23048, 23116, 23368, 23572, 24200, 25176, 25524, 28428, 29056}
	alive := dedupePids(list)
	t.Logf("alive=%v collapsed=%v", alive, collapseTreeRoots(alive))
}

func TestProbeAlive(t *testing.T) {
	for _, pid := range []uint32{1804, 1888, 2756, 6420, 8456, 12100, 12536, 18128, 23572, 25524} {
		t.Logf("pid=%d alive=%v", pid, processAlive(pid))
	}
}
