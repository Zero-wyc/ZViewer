//go:build windows && amd64

// 本文件是一个实验探针，不参与生产路径。它要回答上层实现「排除多个进程的声音」时
// 唯一可行的算法问题：系统环回与「某进程 include 环回」两路 48kHz 立体声 S16LE
// PCM 是否样本级对齐、幅度是否一致，从而 system - Σ被排除进程 能否真正抵消。
//
// 探针只在 ZVIEWER_TEST_SUBTRACT=1 时运行，会通过 winmm.PlaySound 真实播放约
// 1.8 秒自生成的宽带噪声（本进程即被采集进程）。PCM 只留在内存，不落盘、不联网。
//
// 与生产代码唯一的差别：GetBuffer 额外取第 5 个参数 pu64QPCPosition（100ns），
// 用于判断两路起点差；若驱动不提供 QPC，则退化为「从 ready 时刻起算的样本序号」。
//
// 运行方式（PowerShell）：
//
//	cd E:\code\dsh\ZViewer原版\源码\desktop
//	$env:ZVIEWER_TEST_AUDIO_DEVICE="1"; $env:ZVIEWER_TEST_SUBTRACT="1"
//	go test ./internal/shareaudio/ -run SubtractProbe -v -count=1
package shareaudio

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	probeRate          = 48000
	probeBytesPerFrame = 4
	probeAnalyzeFrames = 1200 * probeRate / 1000 // 只分析 play 后的前 1.2 秒
	probeMaxFrames     = 2400 * probeRate / 1000 // 采集缓冲上限（含 play 前的基线）
	probeScanFrames    = 2048                    // offset 搜索范围 ±2048 帧
	probeCoarseStep    = 8                       // 先 8 帧粗扫，再在最优附近逐帧精扫
	probeBaselineWait  = 500 * time.Millisecond  // play 前先记一段基线，用来发现环境声
	probeSoundSeconds  = 1.8
	probeNoiseAmp      = 8000 // 约 -12 dBFS，够响但不刺耳
)

const (
	sndAsync     = 0x0001
	sndNoDefault = 0x0002
	sndMemory    = 0x0004
)

var (
	probeWinmm     = windows.NewLazySystemDLL("winmm.dll")
	probePlaySound = probeWinmm.NewProc("PlaySoundW")
)

// probePacket 是 GetBuffer 一次返回的数据，带 QPC（100ns）。
type probePacket struct {
	pcm    []byte
	frames uint32
	flags  uint32
	devPos uint64
	qpc    uint64
}

// probeStream 把一路 PCM 收进内存，并记录包长/QPC 统计。capture 协程写，测试协程读。
type probeStream struct {
	mu        sync.Mutex
	pcm       []int16
	gate      int // play 时刻在 pcm 中的帧位置（分析起点）
	gateSet   bool
	capacity  int
	packets   int
	silent    int
	non480    int
	minFrames uint32
	maxFrames uint32
	qpcFirst  uint64
	qpcPrev   uint64
	qpcSeen   int
	qpcZero   int
	steps     []int64
	head      []string
	gaps      []string // QPC 步长与包长不符的时间戳跳变
}

func newProbeStream(capacityFrames int) *probeStream {
	return &probeStream{capacity: capacityFrames, minFrames: ^uint32(0)}
}

func (s *probeStream) push(p probePacket) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.packets++
	if p.flags&audclntBufferflagsSilent != 0 {
		s.silent++
	}
	if p.frames%480 != 0 {
		s.non480++
	}
	if p.frames < s.minFrames {
		s.minFrames = p.frames
	}
	if p.frames > s.maxFrames {
		s.maxFrames = p.frames
	}
	if p.qpc == 0 {
		s.qpcZero++
	} else {
		s.qpcSeen++
		if s.qpcFirst == 0 {
			s.qpcFirst = p.qpc
		}
		if s.qpcPrev != 0 {
			step := int64(p.qpc) - int64(s.qpcPrev)
			s.steps = append(s.steps, step)
			// QPC 步长本该等于包长（480 帧 = 100000 x100ns）。偏差 >5ms 说明时间戳跳变，
			// 即这一段音频没有按包长交付（丢帧/设备位置跳变），按样本序号累加会失配。
			if expect := float64(p.frames) * 1e7 / probeRate; math.Abs(float64(step)-expect) > 50000 {
				s.gaps = append(s.gaps, fmt.Sprintf("#%d 帧位置=%d step=%.1fms 期望=%.1fms",
					s.packets-1, len(s.pcm)/2, float64(step)/1e4, expect/1e4))
			}
			if len(s.head) < 5 {
				s.head = append(s.head, fmt.Sprintf("frames=%d qpc=%d step=%.0fus",
					p.frames, p.qpc, float64(step)/10))
			}
		} else if len(s.head) < 5 {
			s.head = append(s.head, fmt.Sprintf("frames=%d qpc=%d", p.frames, p.qpc))
		}
		s.qpcPrev = p.qpc
	}
	room := s.capacity - len(s.pcm)/2
	if room > 0 && p.frames > 0 {
		n := int(p.frames)
		if n > room {
			n = room
		}
		for i := 0; i < n*2; i++ {
			s.pcm = append(s.pcm, int16(binary.LittleEndian.Uint16(p.pcm[i*2:])))
		}
	}
}

func (s *probeStream) setGate() {
	s.mu.Lock()
	s.gate = len(s.pcm) / 2
	s.gateSet = true
	s.mu.Unlock()
}

// segment 返回从 gate 起最多 limit 帧的副本。
func (s *probeStream) segment(limit int) []int16 {
	s.mu.Lock()
	defer s.mu.Unlock()
	start := s.gate
	if !s.gateSet || start < 0 || start > len(s.pcm)/2 {
		start = 0
	}
	end := start + limit
	if end > len(s.pcm)/2 {
		end = len(s.pcm) / 2
	}
	return append([]int16(nil), s.pcm[start*2:end*2]...)
}

// baselineRMS 是 play 之前那段（gate 之前）的 RMS，用来判断环境里是否本来就有声音。
func (s *probeStream) baselineRMS() (float64, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	end := s.gate
	if !s.gateSet || end > len(s.pcm)/2 {
		end = len(s.pcm) / 2
	}
	if end <= 0 {
		return 0, 0
	}
	var acc float64
	for _, v := range s.pcm[:end*2] {
		f := float64(v)
		acc += f * f
	}
	return math.Sqrt(acc / float64(end*2)), end
}

func (s *probeStream) snapshot() (packets, silent, non480 int, minF, maxF uint32, qpcFirst uint64, qpcSeen, qpcZero int, steps []int64, head, gaps []string, frames int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.minFrames == ^uint32(0) {
		s.minFrames = 0
	}
	return s.packets, s.silent, s.non480, s.minFrames, s.maxFrames,
		s.qpcFirst, s.qpcSeen, s.qpcZero, append([]int64(nil), s.steps...),
		append([]string(nil), s.head...), append([]string(nil), s.gaps...), len(s.pcm) / 2
}

// runCaptureProbe 与生产 runCapture 的调用序列一致，只把 GetBuffer 的 QPC 也带出来。
func runCaptureProbe(ctx context.Context, client, event uintptr, ready func(), sink func(probePacket)) error {
	flags := uintptr(audclntStreamflagsEventCallback | audclntStreamflagsAutoConvertPCM |
		audclntStreamflagsSrcDefaultQuality | audclntStreamflagsLoopback)
	wf := waveFormatEx{FormatTag: 1, Channels: 2, SamplesPerSec: 48000, AvgBytesPerSec: 192000, BlockAlign: 4, BitsPerSample: 16}
	if err := hresult(callCOM(unsafe.Pointer(client), 3, audclntSharemodeShared, flags, 0, 0, uintptr(unsafe.Pointer(&wf)), 0)); err != nil {
		return fmt.Errorf("IAudioClient.Initialize: %w", err)
	}
	if err := hresult(callCOM(unsafe.Pointer(client), 13, event)); err != nil {
		return fmt.Errorf("SetEventHandle: %w", err)
	}
	iid := guidValue(iidAudioCaptureClient)
	var capture uintptr
	if err := hresult(callCOM(unsafe.Pointer(client), 14, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&capture)))); err != nil {
		return fmt.Errorf("GetService(IAudioCaptureClient): %w", err)
	}
	defer callCOM(unsafe.Pointer(capture), 2)
	if err := hresult(callCOM(unsafe.Pointer(client), 10)); err != nil {
		return fmt.Errorf("IAudioClient.Start: %w", err)
	}
	defer callCOM(unsafe.Pointer(client), 11)
	if ready != nil {
		ready()
	}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		result, _, _ := waitForSingleObject.Call(event, 200)
		if result == uintptr(windows.WAIT_TIMEOUT) {
			continue
		}
		if result != windows.WAIT_OBJECT_0 {
			return errors.New("WASAPI event wait failed")
		}
		for {
			var data uintptr
			var frames, pktFlags uint32
			var devPos, qpc uint64
			hr := callCOM(unsafe.Pointer(capture), 3,
				uintptr(unsafe.Pointer(&data)),
				uintptr(unsafe.Pointer(&frames)),
				uintptr(unsafe.Pointer(&pktFlags)),
				uintptr(unsafe.Pointer(&devPos)),
				uintptr(unsafe.Pointer(&qpc)))
			if uint32(hr) == 0x08890001 {
				break
			}
			if err := hresult(hr); err != nil {
				return fmt.Errorf("IAudioCaptureClient.GetBuffer: %w", err)
			}
			n := int(frames) * probeBytesPerFrame
			packet := make([]byte, n)
			if pktFlags&audclntBufferflagsSilent == 0 && n > 0 {
				copy(packet, unsafe.Slice((*byte)(unsafe.Pointer(data)), n))
			}
			if err := hresult(callCOM(unsafe.Pointer(capture), 4, uintptr(frames))); err != nil {
				return fmt.Errorf("IAudioCaptureClient.ReleaseBuffer: %w", err)
			}
			if n > 0 {
				sink(probePacket{pcm: packet, frames: frames, flags: pktFlags, devPos: devPos, qpc: qpc})
			}
		}
	}
}

// probeCaptureSystem 复制 captureSystem 的调用序列，走探针版 runCaptureProbe。
func probeCaptureSystem(ctx context.Context, ready func(), sink func(probePacket)) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE)
	if failed(hr) {
		return hresult(hr)
	}
	defer coUninitialize.Call()
	clsid := guidValue(clsidMMDeviceEnumerator)
	iid := guidValue(iidMMDeviceEnumerator)
	var enumerator uintptr
	hr, _, _ = coCreateInstance.Call(uintptr(unsafe.Pointer(&clsid)), 0, clsctxInprocServer, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&enumerator)))
	if err := hresult(hr); err != nil {
		return err
	}
	defer callCOM(unsafe.Pointer(enumerator), 2)
	var device uintptr
	hr = callCOM(unsafe.Pointer(enumerator), 4, eDataFlowRender, eRoleMultimedia, uintptr(unsafe.Pointer(&device)))
	if err := hresult(hr); err != nil {
		return err
	}
	defer callCOM(unsafe.Pointer(device), 2)
	iid = guidValue(iidAudioClient)
	var client uintptr
	hr = callCOM(unsafe.Pointer(device), 3, uintptr(unsafe.Pointer(&iid)), clsctxInprocServer, 0, uintptr(unsafe.Pointer(&client)))
	if err := hresult(hr); err != nil {
		return err
	}
	defer callCOM(unsafe.Pointer(client), 2)
	event, _, _ := createEvent.Call(0, 0, 0, 0)
	if event == 0 {
		return errors.New("CreateEventW failed")
	}
	defer closeHandle.Call(event)
	return runCaptureProbe(ctx, client, event, ready, sink)
}

// probeCaptureProcess 复制 captureProcess 的调用序列，走探针版 runCaptureProbe。
func probeCaptureProcess(ctx context.Context, pid, loopMode uint32, ready func(), sink func(probePacket)) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE)
	if failed(hr) {
		return hresult(hr)
	}
	defer coUninitialize.Call()
	event, _, _ := createEvent.Call(0, 0, 0, 0)
	if event == 0 {
		return errors.New("CreateEventW failed")
	}
	defer closeHandle.Call(event)
	params := activationParams{ActivationType: processLoopbackActivation}
	params.Process.TargetProcessId = pid
	params.Process.ProcessLoopbackMode = loopMode
	pv := propVariant{vt: 65, value: unsafe.Sizeof(params), extra: uintptr(unsafe.Pointer(&params))}
	var op uintptr
	if err := activateAudioInterfaceAsync.Find(); err != nil {
		return err
	}
	h := &eventHandler{vtbl: &handlerVtbl, refs: 1, done: make(chan struct{})}
	iid := guidValue(iidAudioClient)
	device, err := windows.UTF16PtrFromString(virtualAudioDeviceProcessLoopback)
	if err != nil {
		return err
	}
	hr, _, _ = activateAudioInterfaceAsync.Call(uintptr(unsafe.Pointer(device)), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&pv)), uintptr(unsafe.Pointer(h)), uintptr(unsafe.Pointer(&op)))
	if err = hresult(hr); err != nil {
		return fmt.Errorf("ActivateAudioInterfaceAsync: %w", err)
	}
	defer callCOM(unsafe.Pointer(op), 2)
	<-h.done
	defer runtime.KeepAlive(h)
	runtime.KeepAlive(&params)
	h.mu.Lock()
	client := h.client
	err = h.err
	h.mu.Unlock()
	if err != nil {
		return fmt.Errorf("activation completion: %w", err)
	}
	if client == 0 {
		return errors.New("activation returned nil IAudioClient")
	}
	defer callCOM(unsafe.Pointer(client), 2)
	return runCaptureProbe(ctx, client, event, ready, sink)
}

// buildNoiseWAV 生成 48kHz 立体声 16bit 的宽带噪声 WAV，内存字节供 PlaySound(SND_MEMORY) 使用。
func buildNoiseWAV(seconds float64) []byte {
	frames := int(seconds * probeRate)
	data := make([]byte, frames*probeBytesPerFrame)
	var x uint32 = 0x9E3779B9
	for i := 0; i < frames*2; i++ {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		v := int16((int32(x>>16) - 32768) * probeNoiseAmp / 32768)
		binary.LittleEndian.PutUint16(data[i*2:], uint16(v))
	}
	wav := make([]byte, 44+len(data))
	copy(wav[0:], "RIFF")
	binary.LittleEndian.PutUint32(wav[4:], uint32(36+len(data)))
	copy(wav[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wav[16:], 16)
	binary.LittleEndian.PutUint16(wav[20:], 1)
	binary.LittleEndian.PutUint16(wav[22:], 2)
	binary.LittleEndian.PutUint32(wav[24:], probeRate)
	binary.LittleEndian.PutUint32(wav[28:], probeRate*probeBytesPerFrame)
	binary.LittleEndian.PutUint16(wav[32:], probeBytesPerFrame)
	binary.LittleEndian.PutUint16(wav[34:], 16)
	copy(wav[36:], "data")
	binary.LittleEndian.PutUint32(wav[40:], uint32(len(data)))
	copy(wav[44:], data)
	return wav
}

// probeAlign 是最优 offset 下的对齐/相减结果。
type probeAlign struct {
	offset    int
	frames    int
	rmsSys    float64
	rmsProc   float64
	rmsRes    float64
	attenDB   float64
	gain      float64
	rmsResG   float64
	attenGDB  float64
	corr      float64
	offset0DB float64 // offset=0 时的衰减，用来判断「本来就对齐」
}

// probeAnalyze 在 ±maxOffset 帧内穷举搜索最优对齐：
//
//	residual(offset) = RMS(system[i] - process[i-offset])
//
// 宽带噪声的极小值只有 1 帧宽，必须逐帧扫描；粗扫+局部精扫会直接错过最小值。
// offset 为负表示 process 内容比 system 滞后 |offset| 帧。
func probeAnalyze(sys, proc []int16, maxOffset int) probeAlign {
	ns, np := len(sys)/2, len(proc)/2
	type sums struct {
		err, ss, pp, sp float64
		frames          int
	}
	eval := func(off int) (sums, float64) {
		i0 := off
		if i0 < 0 {
			i0 = 0
		}
		i1 := np + off
		if i1 > ns {
			i1 = ns
		}
		if i1-i0 < 480 {
			return sums{}, math.Inf(1)
		}
		var s sums
		s.frames = i1 - i0
		for i := i0; i < i1; i++ {
			j := i - off
			s0 := float64(sys[2*i])
			s1 := float64(sys[2*i+1])
			p0 := float64(proc[2*j])
			p1 := float64(proc[2*j+1])
			d0, d1 := s0-p0, s1-p1
			s.err += d0*d0 + d1*d1
			s.ss += s0*s0 + s1*s1
			s.pp += p0*p0 + p1*p1
			s.sp += s0*p0 + s1*p1
		}
		return s, math.Sqrt(s.err / float64(2*s.frames))
	}
	var best sums
	bestRMS := math.Inf(1)
	bestOff := 0
	for off := -maxOffset; off <= maxOffset; off++ {
		s, r := eval(off)
		if r < bestRMS {
			bestRMS, bestOff, best = r, off, s
		}
	}
	out := probeAlign{offset: bestOff, frames: best.frames, rmsRes: bestRMS}
	if best.frames == 0 || best.pp == 0 {
		return out
	}
	out.rmsSys = math.Sqrt(best.ss / float64(2*best.frames))
	out.rmsProc = math.Sqrt(best.pp / float64(2*best.frames))
	out.attenDB = 10 * math.Log10((best.err+1e-12)/best.pp)
	out.corr = best.sp / math.Sqrt(best.ss*best.pp)
	g := best.sp / best.pp
	errG := best.ss - 2*g*best.sp + g*g*best.pp
	if errG < 0 {
		errG = 0
	}
	out.gain = g
	out.rmsResG = math.Sqrt(errG / float64(2*best.frames))
	out.attenGDB = 10 * math.Log10((errG+1e-12)/best.pp)
	if s0, _ := eval(0); s0.pp > 0 {
		out.offset0DB = 10 * math.Log10((s0.err+1e-12)/s0.pp)
	}
	return out
}

// probeOnsetMS 返回从段首起第一处连续响度超过阈值的位置（毫秒），用来量采集/播放延迟。
func probeOnsetMS(seg []int16, threshold float64) float64 {
	frames := len(seg) / 2
	run := 0
	for i := 0; i < frames; i++ {
		l := math.Abs(float64(seg[2*i]))
		r := math.Abs(float64(seg[2*i+1]))
		if l > threshold || r > threshold {
			run++
			if run >= 3 {
				return float64(i-2) * 1000 / probeRate
			}
		} else {
			run = 0
		}
	}
	return -1
}

func probeAwaitReady(ch <-chan struct{}, errCh <-chan error, name string, timeout time.Duration) error {
	select {
	case <-ch:
		return nil
	case err := <-errCh:
		if err == nil {
			err = errors.New("capture exited before ready")
		}
		return fmt.Errorf("%s capture: %w", name, err)
	case <-time.After(timeout):
		return fmt.Errorf("%s capture not ready within %v", name, timeout)
	}
}

// TestSubtractProbe 判定「系统环回 - 进程环回」能否把该进程的声音消掉。
func TestSubtractProbe(t *testing.T) {
	if os.Getenv("ZVIEWER_TEST_SUBTRACT") != "1" {
		t.Skip("set ZVIEWER_TEST_SUBTRACT=1 to run the loopback subtraction probe (plays ~1.8s of noise)")
	}
	started := time.Now()
	pid := uint32(os.Getpid())
	sys := newProbeStream(probeMaxFrames)
	proc := newProbeStream(probeMaxFrames)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sysReady, procReady := make(chan struct{}), make(chan struct{})
	sysErr, procErr := make(chan error, 1), make(chan error, 1)
	go func() { sysErr <- probeCaptureSystem(ctx, func() { close(sysReady) }, sys.push) }()
	go func() {
		procErr <- probeCaptureProcess(ctx, pid, processLoopbackIncludeTree, func() { close(procReady) }, proc.push)
	}()
	if err := probeAwaitReady(sysReady, sysErr, "system", 6*time.Second); err != nil {
		t.Fatalf("system 未就绪: %v", err)
	}
	if err := probeAwaitReady(procReady, procErr, "process", 6*time.Second); err != nil {
		t.Fatalf("process 未就绪: %v", err)
	}

	// 先记 500ms 基线：若环境本来就在放音乐，后面的残差会被污染，必须能看出来。
	time.Sleep(probeBaselineWait)
	sys.setGate()
	proc.setGate()
	wav := buildNoiseWAV(probeSoundSeconds)
	ok, _, callErr := probePlaySound.Call(uintptr(unsafe.Pointer(&wav[0])), 0, sndMemory|sndAsync|sndNoDefault)
	if ok == 0 {
		t.Fatalf("PlaySoundW 失败: %v", callErr)
	}
	time.Sleep(1500 * time.Millisecond)
	runtime.KeepAlive(wav)
	cancel()
	sysEnd, procEnd := <-sysErr, <-procErr
	if sysEnd != nil && !errors.Is(sysEnd, context.Canceled) {
		t.Fatalf("system 采集异常: %v", sysEnd)
	}
	if procEnd != nil && !errors.Is(procEnd, context.Canceled) {
		t.Fatalf("process 采集异常: %v", procEnd)
	}

	sysSeg := sys.segment(probeAnalyzeFrames)
	procSeg := proc.segment(probeAnalyzeFrames)
	if len(sysSeg) < probeRate || len(procSeg) < probeRate {
		t.Fatalf("采集数据不足: system=%d 帧, process=%d 帧", len(sysSeg)/2, len(procSeg)/2)
	}

	sp, ssilent, snon, smin, smax, sqpc, sqseen, sqzero, ssteps, shead, sgaps, sframes := sys.snapshot()
	pp, psilent, pnon, pmin, pmax, pqpc, pqseen, pqzero, psteps, phead, pgaps, pframes := proc.snapshot()
	sysBase, sysBaseFrames := sys.baselineRMS()
	procBase, procBaseFrames := proc.baselineRMS()

	t.Logf("采集: system 帧=%d 包=%d 长[%d..%d] 非480倍数=%d silent=%d QPC包=%d 零QPC=%d",
		sframes, sp, smin, smax, snon, ssilent, sqseen, sqzero)
	t.Logf("采集: process 帧=%d 包=%d 长[%d..%d] 非480倍数=%d silent=%d QPC包=%d 零QPC=%d",
		pframes, pp, pmin, pmax, pnon, psilent, pqseen, pqzero)
	for i := range shead {
		t.Logf("system 前5包 #%d: %s", i, shead[i])
	}
	for i := range phead {
		t.Logf("process 前5包 #%d: %s", i, phead[i])
	}
	t.Logf("QPC 步长: system 唯一值数=%v process=%v（期望 480帧=100000ns=100.0us）",
		probeStepSummary(ssteps), probeStepSummary(psteps))
	t.Logf("QPC 时间戳跳变(与包长偏差>5ms): system=%d process=%d", len(sgaps), len(pgaps))
	for i, g := range sgaps {
		if i < 3 {
			t.Logf("  system gap: %s", g)
		}
	}
	for i, g := range pgaps {
		if i < 3 {
			t.Logf("  process gap: %s", g)
		}
	}
	if sqpc != 0 && pqpc != 0 {
		qf := func(q uint64) float64 { return float64(q) * probeRate / 1e7 }
		t.Logf("QPC 第一包样本位置: system=%.0f process=%.0f 差=%.0f 帧 (%.2f ms)",
			qf(sqpc), qf(pqpc), qf(sqpc)-qf(pqpc), (qf(sqpc)-qf(pqpc))*1000/probeRate)
	}

	// 按样本序号（从 ready 起算）给出 QPC 换算的 gate 位置差，作为对齐的独立交叉验证。
	sysGatePos := float64(sys.gate) + float64(sqpc)*probeRate/1e7
	procGatePos := float64(proc.gate) + float64(pqpc)*probeRate/1e7
	t.Logf("基线(play 前): system RMS=%.1f (%d 帧) process RMS=%.1f (%d 帧)  ← 明显>0 说明环境本来有声音",
		sysBase, sysBaseFrames, procBase, procBaseFrames)
	t.Logf("噪声段: system=%d 帧 process=%d 帧, 起播后首个响声 system=%.0fms process=%.0fms",
		len(sysSeg)/2, len(procSeg)/2, probeOnsetMS(sysSeg, 300), probeOnsetMS(procSeg, 300))

	a := probeAnalyze(sysSeg, procSeg, probeScanFrames)
	t.Logf("对齐: 最优 offset=%d 帧 (%.2f ms), 重叠=%d 帧",
		a.offset, float64(a.offset)*1000/probeRate, a.frames)
	t.Logf("RMS: system=%.1f process=%.1f 比例=%.3f",
		a.rmsSys, a.rmsProc, a.rmsSys/a.rmsProc)
	t.Logf("残余: RMS=%.1f 衰减=%.1f dB (相对 process), offset=0 时衰减=%.1f dB",
		a.rmsRes, a.attenDB, a.offset0DB)
	t.Logf("幅度: 最优增益 g=%.4f, 乘 g 后 RMS=%.1f 衰减=%.1f dB, 相关系数=%.4f",
		a.gain, a.rmsResG, a.attenGDB, a.corr)
	if sqpc != 0 && pqpc != 0 && a.frames > 0 {
		qpcOff := -(sysGatePos - procGatePos)
		t.Logf("QPC 换算 offset=%.0f 帧 (%.2fms), 内容 offset=%d 帧, 二者相差=%.0f 帧 (%.2fms)",
			qpcOff, qpcOff*1000/probeRate, a.offset,
			float64(a.offset)-qpcOff, (float64(a.offset)-qpcOff)*1000/probeRate)
	}

	// 漂移检查：把 1.2 秒窗口切成 4 段，各自独立搜 offset。各段一致 => 两路无相对时钟漂移。
	const parts = 4
	partFrames := len(sysSeg) / 2 / parts
	t.Logf("分段对齐(每段 %d 帧 ≈ %dms):", partFrames, partFrames*1000/probeRate)
	for k := 0; k < parts; k++ {
		s0, s1 := k*partFrames*2, (k+1)*partFrames*2
		pa := probeAnalyze(sysSeg[s0:s1], procSeg[s0:s1], probeScanFrames)
		t.Logf("  段%d offset=%d 帧 (%.2fms) 衰减=%.1f dB 增益=%.4f",
			k, pa.offset, float64(pa.offset)*1000/probeRate, pa.attenDB, pa.gain)
	}
	t.Logf("耗时: %v", time.Since(started).Round(time.Millisecond))

	if a.rmsProc < 100 {
		t.Fatalf("process 路几乎没采到噪声（RMS=%.1f）：检查默认播放设备与音量", a.rmsProc)
	}
}

func probeStepSummary(steps []int64) string {
	if len(steps) == 0 {
		return "n/a"
	}
	uniq := map[int64]struct{}{}
	minStep, maxStep := steps[0], steps[0]
	for _, s := range steps {
		uniq[s] = struct{}{}
		if s < minStep {
			minStep = s
		}
		if s > maxStep {
			maxStep = s
		}
	}
	return fmt.Sprintf("%d 种 [%d..%d]ns", len(uniq), minStep, maxStep)
}

// TestSubtractProbeAnalyzer 用合成信号自检对齐数学：把 process 噪声整体延迟 delay 帧写进
// system（system 滞后 delay 帧），扫描必须找回 offset=+delay，且乘增益后相减应残留 < -40 dB。不依赖音频设备。
func TestSubtractProbeAnalyzer(t *testing.T) {
	const frames = 24000
	const delay = 123
	proc := make([]int16, frames*2)
	var x uint32 = 0x1234567
	for i := range proc {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		proc[i] = int16((int32(x>>16) - 32768) * probeNoiseAmp / 32768)
	}
	sys := make([]int16, frames*2)
	copy(sys[delay*2:], proc[:(frames-delay)*2])
	a := probeAnalyze(sys, proc, probeScanFrames)
	if a.offset != delay || a.frames != frames-delay {
		t.Fatalf("offset=%d frames=%d, want %d/%d", a.offset, a.frames, delay, frames-delay)
	}
	if a.attenGDB > -40 {
		t.Fatalf("合成信号相减衰减只有 %.1f dB，期望 < -40 dB", a.attenGDB)
	}
}
