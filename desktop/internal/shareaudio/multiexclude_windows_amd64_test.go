//go:build windows && amd64

package shareaudio

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var playSoundW = windows.NewLazySystemDLL("winmm.dll").NewProc("PlaySoundW")

// PlaySound 标志：异步 + 循环 + 从文件播放
const (
	playAsync = 0x0001
	playLoop  = 0x0008
	playFile  = 0x00020000
)

// 生成一段 1 秒的循环噪声 WAV，用 PlaySound 从本进程播放，
// 这样「排除本进程」应该把这段声音从系统混音里减掉。
func startNoise(t *testing.T) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "noise.wav")
	const rate = 48000
	const frames = rate
	buf := make([]byte, 44+frames*4)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:], uint32(len(buf)-8))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:], 16)
	binary.LittleEndian.PutUint16(buf[20:], 1)
	binary.LittleEndian.PutUint16(buf[22:], 2)
	binary.LittleEndian.PutUint32(buf[24:], rate)
	binary.LittleEndian.PutUint32(buf[28:], rate*4)
	binary.LittleEndian.PutUint16(buf[32:], 4)
	binary.LittleEndian.PutUint16(buf[34:], 16)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:], frames*4)
	rng := rand.New(rand.NewSource(1))
	for i := 0; i < frames*2; i++ {
		v := int16(rng.Intn(20000) - 10000)
		binary.LittleEndian.PutUint16(buf[44+i*2:], uint16(v))
	}
	if err := os.WriteFile(path, buf, 0o600); err != nil {
		t.Fatalf("write wav: %v", err)
	}
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatalf("utf16: %v", err)
	}
	r, _, callErr := playSoundW.Call(uintptr(unsafe.Pointer(p)), 0, playFile|playAsync|playLoop)
	if r == 0 {
		t.Fatalf("PlaySound failed: %v", callErr)
	}
	t.Cleanup(func() { playSoundW.Call(0, 0, 0) })
}

// 「仅指定进程」多选：勾中的几棵树各自采集后相加。这里用一个真实进程
// （自己，正在放噪声）+ 一个打不开的 pid，验证相加路径能跑且有声音。
func TestMultiIncludeCapturesOwnAudio(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_SUBTRACT") != "1" {
		t.Skip("set ZVIEWER_TEST_SUBTRACT=1 with a playback device to run")
	}
	startNoise(t)
	time.Sleep(300 * time.Millisecond)

	base := captureRMS(t, "system", nil, 3*time.Second)
	if base < 500 {
		t.Fatalf("no audible noise captured (RMS=%.1f), check device", base)
	}
	got := captureRMS(t, "process", []uint32{uint32(os.Getpid()), 0xfffffffe}, 4*time.Second)
	t.Logf("system RMS=%.1f, multi-include RMS=%.1f, ratio=%.3f", base, got, got/base)
	if got < base*0.4 {
		t.Fatalf("inclusion lost the process audio: ratio=%.3f (want >= 0.4)", got/base)
	}
}

func rms(pcm []byte) float64 {
	if len(pcm) < 4 {
		return 0
	}
	var sum float64
	n := len(pcm) / 2
	for i := 0; i < n; i++ {
		v := float64(int16(binary.LittleEndian.Uint16(pcm[i*2:])))
		sum += v * v
	}
	return math.Sqrt(sum / float64(n))
}

// 采集 dur 时长，丢掉前 1.2 秒（标定期），返回剩余部分的 RMS。
func captureRMS(t *testing.T, mode string, pids []uint32, dur time.Duration) float64 {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), dur)
	defer cancel()
	var collected []byte
	err := Capture(ctx, mode, 0, pids, nil, func(chunk []byte) {
		collected = append(collected, chunk...)
	})
	if err != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
		t.Fatalf("capture %s: %v", mode, err)
	}
	const skipBytes = 48000 * 4 // 1 秒
	if len(collected) <= skipBytes {
		t.Fatalf("capture %s produced %d bytes", mode, len(collected))
	}
	return rms(collected[skipBytes:])
}

func TestMultiExcludeSubtractsOwnAudio(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_SUBTRACT") != "1" {
		t.Skip("set ZVIEWER_TEST_SUBTRACT=1 with a playback device to run")
	}
	startNoise(t)
	time.Sleep(300 * time.Millisecond)

	base := captureRMS(t, "system", nil, 3*time.Second)
	// 第二个 pid 故意给一个打不开的：多路路径仍然要能跑
	got := captureRMS(t, "exclude-process", []uint32{uint32(os.Getpid()), 0xfffffffe}, 4*time.Second)
	t.Logf("system RMS=%.1f, multi-exclude RMS=%.1f, ratio=%.3f", base, got, got/base)
	if base < 500 {
		t.Fatalf("no audible noise captured (RMS=%.1f), check device", base)
	}
	if got/base > 0.25 {
		t.Fatalf("exclusion ineffective: ratio=%.3f (want < 0.25)", got/base)
	}
	// 对照：多路采集结束后设备仍要能正常出声（证明上面的 0.0 是相减抵消，不是链路静音）
	base2 := captureRMS(t, "system", nil, 2*time.Second)
	t.Logf("system RMS after multi-exclude=%.1f", base2)
	if base2/base < 0.5 {
		t.Fatalf("device went silent after multi-exclude (%.1f vs %.1f)", base2, base)
	}
}
