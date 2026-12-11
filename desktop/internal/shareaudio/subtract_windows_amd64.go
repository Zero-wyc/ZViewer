//go:build windows && amd64

package shareaudio

// 多进程排除：WASAPI 进程环回一次只能 include/exclude 一棵进程树，
// 所以「排除多个进程」= 系统混音减去每棵被排除进程树的声音。
//
// 两路采集来自同一个音频引擎，样本级完全一致（实测 g=1.0000、corr=1.0000）。
// 对齐用 IAudioCaptureClient::GetBuffer 返回的 QPC（每个包首帧的精确时间戳）：
// 两路共用同一个系统时钟，把每个包直接写到「QPC → 48kHz 帧号」的绝对时间轴上，
// 相减时两边帧号相同，天然样本级对齐。
//
// 早先那版靠内容互相关在 ±1s 里搜延迟，遇到音乐就出事：120BPM 的鼓点每 500ms
// 一个周期，互相关在 ±500ms 处同样是最小值，于是会锁到一个鼓点周期上，
// 结果不是抵消而是「原声 - 延迟 500ms 的原声」= 明显重音。QPC 只可能差一两个包，
// 所以互相关只在 ±30ms 的窄窗里做一次精修，不会跨到节拍周期上。

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	mixSampleRate  = 48000
	mixBlockFrames = 960 // 20ms
	// 一路超过这么久没新包就按静音推进，避免卡住整条输出
	mixStallTimeout = 250 * time.Millisecond
	// 时间轴保留余量（帧）
	mixKeepFrames = 72000
	// 标定/耦合的重试节流：没耦合上的源每隔这么久再估一次
	calibInterval = time.Second
)

// mixClock 把 QPC（100ns）换算成 48kHz 帧号。锚点取本次混音里第一个带
// QPC 的包：两路同设备同时钟，换算到同一根轴后帧号可直接相减。
type mixClock struct {
	anchor uint64
	set    bool
}

func (c *mixClock) frames(qpc uint64) (int64, bool) {
	if qpc == 0 {
		return 0, false
	}
	if !c.set {
		c.anchor = qpc
		c.set = true
	}
	if qpc < c.anchor {
		return 0, false
	}
	return int64(qpc-c.anchor) * mixSampleRate / 10_000_000, true
}

// mixSource 是一路采集在自身样本计数上的数据（追加写，不依赖 QPC）。
type mixSource struct {
	label   string
	event   uintptr
	client  uintptr
	capture uintptr
	clock   *mixClock
	// appendOnly 跳过 QPC，按到达顺序追加（用于排查/兜底）。
	appendOnly bool

	base int64 // data[0] 对应的帧号（绝对时间轴）
	data []int16
	end  int64 // 已写入区间的右端（不含）

	started bool
	// coupled 表示已经和系统这一路标定过延迟。没标定的源绝不参与相减：
	// 错位相减不是「抵消」，而是把同一段声音当成两段不同声音叠上去，能量反而变大。
	coupled bool
	// lastTry 是上一次尝试标定的时间，避免每 10ms 就做一次互相关搜索。
	lastTry  time.Time
	lastData time.Time
	// 与系统这一路的相对延迟（帧）：system[n] 对齐 src[n+delay]
	delay int64
	// gain 是这一路在系统混音里的幅度比例（最小二乘拟合），默认 1
	gain float64
	// pid 是这一路对应的进程（会话混音用来判断进程是否已退出）
	pid uint32
}

func (s *mixSource) grow(need int) {
	if need <= len(s.data) {
		return
	}
	next := make([]int16, need)
	copy(next, s.data)
	s.data = next
}

// write 追加一包 PCM：等价于写到当前末尾（没有 QPC 的兜底路径）。
func (s *mixSource) write(frames int, ptr unsafe.Pointer, silent bool) {
	s.writeAt(s.end, frames, ptr, silent)
}

// writeAt 把一包 PCM 写到绝对帧号 pos（QPC 时间轴）。
func (s *mixSource) writeAt(pos int64, frames int, ptr unsafe.Pointer, silent bool) {
	if frames <= 0 {
		return
	}
	// 设备重启或长时间停顿时帧号会跳很远，直接重开一段，别按秒补静音把内存撑爆。
	if pos-s.end > mixSampleRate {
		s.base = pos
		s.data = s.data[:0]
		s.end = pos
	}
	if pos < s.base || pos+int64(frames) <= s.end {
		return // 迟到包或整包落在已写区间里，丢掉
	}
	if pos > s.end {
		s.fillSilence(pos)
	}
	// off 是采样下标（int16 个数），必须把帧数乘 2：混音时 sample() 也按 *2 取。
	off := int((pos - s.base) * 2)
	s.grow(off + frames*2)
	dst := s.data[off : off+frames*2]
	if silent {
		for i := range dst {
			dst[i] = 0
		}
	} else {
		src := unsafe.Slice((*int16)(ptr), frames*2)
		copy(dst, src)
	}
	if end := pos + int64(frames); end > s.end {
		s.end = end
	}
	s.started = true
	s.lastData = time.Now()
}

// fillSilence 补齐到帧号 target。
func (s *mixSource) fillSilence(target int64) {
	if target <= s.end {
		return
	}
	need := int(target - s.end)
	off := int((s.end - s.base) * 2)
	s.grow(off + need*2)
	for i := off; i < off+need*2; i++ {
		s.data[i] = 0
	}
	s.end = target
}

// trim 丢掉 before 之前的帧。
func (s *mixSource) trim(before int64) {
	if before <= s.base {
		return
	}
	cut := int((before - s.base) * 2)
	if cut >= len(s.data) {
		s.base = before
		s.data = s.data[:0]
		return
	}
	s.data = append(s.data[:0], s.data[cut:]...)
	s.base = before
}

// sample 取帧号 idx 的左右采样。
func (s *mixSource) sample(idx int64) (int32, int32, bool) {
	off := int((idx - s.base) * 2)
	if off < 0 || off+1 >= len(s.data) || idx >= s.end {
		return 0, 0, false
	}
	return int32(s.data[off]), int32(s.data[off+1]), true
}

// energy 返回一段窗口的能量（左右相加）。
func (s *mixSource) energy(start, frames int64) float64 {
	var sum float64
	for i := int64(0); i < frames; i++ {
		l, r, ok := s.sample(start + i)
		if !ok {
			continue
		}
		sum += float64(l*l + r*r)
	}
	return sum
}

// estimateTransfer 估计 src 相对 system 的延迟 d 与幅度增益 g，满足
// system[n] ≈ g*src[n+d] 里的「被排除应用那一份」。
//
// 这里不能用「残差最小」判定对齐：系统混音里通常还混着别的应用的声音
// （实测空闲时 RMS 就有 5000+），残差地板永远压不下去，错位与对齐看起来一样好。
// 改用归一化互相关：不相关的其他声音只抬分母、不抬峰，峰位置仍然可靠。
func estimateTransfer(system, src *mixSource) (int64, float64, bool) {
	const win = 8192   // 170ms 分析窗
	const span = 12000 // ±250ms 搜索范围
	end := system.end
	if v := src.end - span; v < end {
		end = v
	}
	start := end - win
	if start < system.base || start < src.base-span {
		return 0, 0, false // 数据还没攒够
	}
	var ex float64
	for i := int64(0); i < win; i++ {
		l, r, ok := system.sample(start + i)
		if !ok {
			continue
		}
		ex += float64(l*l + r*r)
	}
	if ex < 1e7 {
		return 0, 0, false // 系统这一窗近乎静音，估不出东西
	}
	// 只对左声道做相关：左右同源，省一半算力。
	moment := func(d, step int64) (sxy, syy, exx float64, n int64) {
		for i := int64(0); i < win; i += step {
			l, _, ok := system.sample(start + i)
			if !ok {
				continue
			}
			sl, _, ok2 := src.sample(start + i + d)
			if !ok2 {
				continue
			}
			x := float64(l)
			y := float64(sl)
			sxy += x * y
			exx += x * x
			syy += y * y
			n++
		}
		return
	}
	bestD, bestScore := int64(0), 0.0
	for d := int64(-span); d <= span; d += 8 {
		sxy, syy, exx, n := moment(d, 4)
		if n < win/8 {
			continue
		}
		den := math.Sqrt(exx * syy)
		if den <= 0 {
			continue
		}
		if s := sxy / den; s > bestScore {
			bestScore, bestD = s, d
		}
	}
	if bestScore <= 0 {
		return 0, 0, false
	}
	for d := bestD - 8; d <= bestD+8; d++ {
		sxy, syy, exx, n := moment(d, 2)
		if n < win/4 {
			continue
		}
		den := math.Sqrt(exx * syy)
		if den <= 0 {
			continue
		}
		if s := sxy / den; s > bestScore {
			bestScore, bestD = s, d
		}
	}
	// 峰够不够突出：低相关说明这一路根本没在系统混音里（进程静音/只放了别的应用的声音），
	// 这时候耦合上去只会减掉不相干的音频。
	if os.Getenv("ZV_MIX_DEBUG") == "1" {
		fmt.Fprintf(os.Stderr, "estimate %s bestD=%d corr=%.3f\n", src.label, bestD, bestScore)
	}
	if bestScore < 0.55 {
		return 0, 0, false
	}
	sxy, syy, _, n := moment(bestD, 2)
	if n == 0 || syy <= 0 {
		return 0, 0, false
	}
	gain := sxy / syy
	if gain < 0.25 || gain > 4 {
		return 0, 0, false
	}
	return bestD, gain, true
}

// captureMultiExclude 采集系统混音并减去每个 pid 的进程树。
func captureMultiExclude(ctx context.Context, pids []uint32, ready func(), emit func([]byte)) error {
	if len(pids) == 0 {
		return errors.New("multi exclude requires at least one PID")
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE)
	if failed(hr) {
		return hresult(hr)
	}
	defer coUninitialize.Call()

	sources := make([]*mixSource, 0, len(pids)+1)
	cleanup := func() {
		for _, s := range sources {
			if s.client != 0 {
				callCOM(unsafe.Pointer(s.client), 11) // Stop
			}
			if s.capture != 0 {
				callCOM(unsafe.Pointer(s.capture), 2)
			}
			if s.client != 0 {
				callCOM(unsafe.Pointer(s.client), 2)
			}
			if s.event != 0 {
				closeHandle.Call(s.event)
			}
		}
	}
	defer cleanup()

	clock := &mixClock{}
	system, err := newMixSource()
	if err != nil {
		return fmt.Errorf("system source: %w", err)
	}
	system.clock = clock
	sources = append(sources, system)
	for _, pid := range pids {
		src, err := newProcessMixSource(pid)
		if err != nil {
			// 打开失败按「这个进程没有声音」处理，不让整条链路失败
			if os.Getenv("ZV_MIX_DEBUG") == "1" {
				fmt.Fprintf(os.Stderr, "open pid=%d failed: %v\n", pid, err)
			}
			continue
		}
		src.clock = clock
		sources = append(sources, src)
	}
	if len(sources) == 1 {
		return errors.New("no process could be captured for exclusion")
	}
	for _, s := range sources {
		if err := startMixSource(s); err != nil {
			return err
		}
	}
	if ready != nil {
		ready()
	}
	return mixLoop(ctx, sources, emit)
}

func newMixSource() (*mixSource, error) {
	event, _, _ := createEvent.Call(0, 0, 0, 0)
	if event == 0 {
		return nil, errors.New("CreateEventW failed")
	}
	client, err := openSystemAudioClient()
	if err != nil {
		closeHandle.Call(event)
		return nil, err
	}
	return &mixSource{label: "system", event: event, client: client}, nil
}

func newProcessMixSource(pid uint32) (*mixSource, error) {
	event, _, _ := createEvent.Call(0, 0, 0, 0)
	if event == 0 {
		return nil, errors.New("CreateEventW failed")
	}
	client, err := openProcessAudioClient(pid, processLoopbackIncludeTree)
	if err != nil {
		closeHandle.Call(event)
		return nil, err
	}
	return &mixSource{label: fmt.Sprintf("pid-%d", pid), event: event, client: client}, nil
}

// startMixSource 初始化并启动一路采集。
func startMixSource(s *mixSource) error {
	flags := uintptr(audclntStreamflagsEventCallback | audclntStreamflagsAutoConvertPCM | audclntStreamflagsSrcDefaultQuality)
	flags |= audclntStreamflagsLoopback
	wf := waveFormatEx{FormatTag: 1, Channels: 2, SamplesPerSec: mixSampleRate, AvgBytesPerSec: mixSampleRate * 4, BlockAlign: 4, BitsPerSample: 16}
	mix := uintptr(unsafe.Pointer(&wf))
	if err := hresult(callCOM(unsafe.Pointer(s.client), 3, audclntSharemodeShared, flags, 0, 0, mix, 0)); err != nil {
		return fmt.Errorf("%s IAudioClient.Initialize: %w", s.label, err)
	}
	if err := hresult(callCOM(unsafe.Pointer(s.client), 13, s.event)); err != nil {
		return fmt.Errorf("%s SetEventHandle: %w", s.label, err)
	}
	iid := guidValue(iidAudioCaptureClient)
	var capture uintptr
	if err := hresult(callCOM(unsafe.Pointer(s.client), 14, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&capture)))); err != nil {
		return fmt.Errorf("%s GetService: %w", s.label, err)
	}
	s.capture = capture
	if err := hresult(callCOM(unsafe.Pointer(s.client), 10)); err != nil {
		return fmt.Errorf("%s Start: %w", s.label, err)
	}
	return nil
}

// drain 把一路已就绪的包按到达顺序追加到时间轴。
func drain(s *mixSource) {
	if s.clock == nil {
		s.clock = &mixClock{}
	}
	for {
		var data uintptr
		var frames, flags uint32
		var devicePos, qpcPos uint64
		hr := callCOM(unsafe.Pointer(s.capture), 3, uintptr(unsafe.Pointer(&data)), uintptr(unsafe.Pointer(&frames)), uintptr(unsafe.Pointer(&flags)), uintptr(unsafe.Pointer(&devicePos)), uintptr(unsafe.Pointer(&qpcPos)))
		if uint32(hr) == 0x08890001 {
			return
		}
		if err := hresult(hr); err != nil {
			return
		}
		if frames > 0 {
			silent := flags&audclntBufferflagsSilent != 0
			if pos, ok := s.clock.frames(qpcPos); ok && !s.appendOnly {
				s.writeAt(pos, int(frames), unsafe.Pointer(data), silent)
			} else {
				// 没有 QPC（个别驱动/进程环回会给 0）：只能按到达顺序追加，
				// 这条路径上相减会失准，混音侧会用能量守卫退回原声。
				s.write(int(frames), unsafe.Pointer(data), silent)
			}
		}
		if err := hresult(callCOM(unsafe.Pointer(s.capture), 4, uintptr(frames))); err != nil {
			return
		}
	}
}

func mixLoop(ctx context.Context, sources []*mixSource, emit func([]byte)) error {
	system := sources[0]
	excluded := sources[1:]
	var out int64
	lastDbg := time.Now()
	lastGuard := time.Now()
	startAt := time.Now()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	buf := make([]byte, mixBlockFrames*4)

	// 每路单独标定。晚出声的源（先静音、后来才开始播）只要真正出声了就会补上标定，
	// 不再像以前的「一秒没包就永久禁用」那样把它整段丢掉——那正是排除失效的主因。
	tryCouple := func(s *mixSource) {
		if s.coupled || !s.started || !system.started {
			return
		}
		if time.Since(s.lastTry) < 300*time.Millisecond {
			return
		}
		s.lastTry = time.Now()
		if d, g, ok := estimateTransfer(system, s); ok {
			s.delay = d
			s.gain = g
			s.coupled = true
			if os.Getenv("ZV_MIX_DEBUG") == "1" {
				fmt.Fprintf(os.Stderr, "couple %s delay=%d gain=%.3f\n", s.label, d, g)
			}
		}
	}

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
		for _, s := range sources {
			r, _, _ := waitForSingleObject.Call(s.event, 0)
			if r == uintptr(windows.WAIT_OBJECT_0) {
				drain(s)
			}
			if s.started && time.Since(s.lastData) > mixStallTimeout {
				s.fillSilence(s.end + 480) // 按 10ms 静音推进
			}
		}
		if !system.started {
			continue
		}
		for _, s := range excluded {
			tryCouple(s)
		}
		// 刚开始时先等「已经出声的源」标定完再开口，别把要排除的声音原样播出去。
		// 上限 2.5 秒：真有源一直不耦合也不该让整条音轨哑掉；超过就带着现有标定开播。
		if out == 0 && time.Since(startAt) < 2500*time.Millisecond {
			pending := false
			for _, s := range excluded {
				if s.started && !s.coupled {
					pending = true
					break
				}
			}
			if pending {
				continue
			}
			// 直接从当前采集位置开播：等标定攒数据时积压的旧音频不补播，避免音画越走越远。
			if system.end-mixBlockFrames > 0 {
				out = system.end - mixBlockFrames
			}
		}
		// 所有已耦合的源都要覆盖到需要的帧号才能输出这一块
		ready := system.end >= out+mixBlockFrames
		for _, s := range excluded {
			if !s.coupled {
				continue
			}
			if s.end < out+mixBlockFrames+s.delay {
				ready = false
				break
			}
		}
		if !ready {
			continue
		}
		if os.Getenv("ZV_MIX_DEBUG") == "1" && time.Since(lastDbg) > time.Second {
			lastDbg = time.Now()
			var sb strings.Builder
			fmt.Fprintf(&sb, "mix out=%d sysEnd=%d sysRms=%.0f", out, system.end, rmsAt(system, out, mixBlockFrames))
			for _, s := range excluded {
				fmt.Fprintf(&sb, " | %s coupled=%v delay=%d rms=%.0f", s.label, s.coupled, s.delay, rmsAt(s, out+s.delay, mixBlockFrames))
			}
			fmt.Fprintln(os.Stderr, sb.String())
		}
		var sysSum, outSum float64
		subs := 0
		for i := int64(0); i < mixBlockFrames; i++ {
			l, r, _ := system.sample(out + i)
			sysSum += float64(l*l + r*r)
			for _, s := range excluded {
				if !s.coupled {
					continue
				}
				if sl, sr, ok := s.sample(out + i + s.delay); ok {
					g := s.gain
					if g <= 0 {
						g = 1
					}
					l -= int32(math.Round(g * float64(sl)))
					r -= int32(math.Round(g * float64(sr)))
					subs++
				}
			}
			outSum += float64(l*l + r*r)
			writeS16(buf[i*4:], l, r)
		}
		// 能量守卫：相减之后反而更响，说明这一块没对齐（QPC 异常、包重叠或迟到）。
		// 宁可原声直通也不能把被排除的声音叠成重音——那正是「排除后反而多一份」的成因。
		if subs > 0 && outSum > sysSum*1.05 {
			for i := int64(0); i < mixBlockFrames; i++ {
				l, r, _ := system.sample(out + i)
				writeS16(buf[i*4:], l, r)
			}
			if time.Since(lastGuard) > time.Second {
				lastGuard = time.Now()
				fmt.Fprintf(os.Stderr, "mix guard: block louder after subtract (sysRms=%.0f outRms=%.0f), passthrough\n", math.Sqrt(sysSum/float64(mixBlockFrames*2)), math.Sqrt(outSum/float64(mixBlockFrames*2)))
			}
		}
		if os.Getenv("ZV_MIX_DEBUG") == "1" && out%48000 < mixBlockFrames {
			lastDbg = time.Now()
			fmt.Fprintf(os.Stderr, "blk out=%d sysRms=%.0f outRms=%.0f subs=%d\n", out, math.Sqrt(sysSum/float64(mixBlockFrames*2)), math.Sqrt(outSum/float64(mixBlockFrames*2)), subs)
		}
		out += mixBlockFrames
		emit(append([]byte(nil), buf...))
		keep := out - mixKeepFrames
		for _, s := range sources {
			s.trim(keep + s.delay)
		}
	}
}


func writeS16(dst []byte, l, r int32) {
	if l > 32767 {
		l = 32767
	} else if l < -32768 {
		l = -32768
	}
	if r > 32767 {
		r = 32767
	} else if r < -32768 {
		r = -32768
	}
	dst[0] = byte(l)
	dst[1] = byte(l >> 8)
	dst[2] = byte(r)
	dst[3] = byte(r >> 8)
}

// openSystemAudioClient 打开默认播放设备的 IAudioClient（系统混音）。
func openSystemAudioClient() (uintptr, error) {
	clsid := guidValue(clsidMMDeviceEnumerator)
	iid := guidValue(iidMMDeviceEnumerator)
	var enumerator uintptr
	hr, _, _ := coCreateInstance.Call(uintptr(unsafe.Pointer(&clsid)), 0, clsctxInprocServer, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&enumerator)))
	if err := hresult(hr); err != nil {
		return 0, err
	}
	defer callCOM(unsafe.Pointer(enumerator), 2)
	var device uintptr
	hr = callCOM(unsafe.Pointer(enumerator), 4, eDataFlowRender, eRoleMultimedia, uintptr(unsafe.Pointer(&device)))
	if err := hresult(hr); err != nil {
		return 0, err
	}
	defer callCOM(unsafe.Pointer(device), 2)
	iid = guidValue(iidAudioClient)
	var client uintptr
	hr = callCOM(unsafe.Pointer(device), 3, uintptr(unsafe.Pointer(&iid)), clsctxInprocServer, 0, uintptr(unsafe.Pointer(&client)))
	if err := hresult(hr); err != nil {
		return 0, err
	}
	return client, nil
}

// openProcessAudioClient 打开某个进程树的环回 IAudioClient。
func openProcessAudioClient(pid, loopMode uint32) (uintptr, error) {
	params := activationParams{ActivationType: processLoopbackActivation}
	params.Process.TargetProcessId = pid
	params.Process.ProcessLoopbackMode = loopMode
	pv := propVariant{vt: 65, value: unsafe.Sizeof(params), extra: uintptr(unsafe.Pointer(&params))}
	var op uintptr
	if err := activateAudioInterfaceAsync.Find(); err != nil {
		return 0, err
	}
	h := &eventHandler{vtbl: &handlerVtbl, refs: 1, done: make(chan struct{})}
	iid := guidValue(iidAudioClient)
	device, err := windows.UTF16PtrFromString(virtualAudioDeviceProcessLoopback)
	if err != nil {
		return 0, err
	}
	hr, _, _ := activateAudioInterfaceAsync.Call(uintptr(unsafe.Pointer(device)), uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&pv)), uintptr(unsafe.Pointer(h)), uintptr(unsafe.Pointer(&op)))
	if err = hresult(hr); err != nil {
		return 0, fmt.Errorf("ActivateAudioInterfaceAsync: %w", err)
	}
	defer callCOM(unsafe.Pointer(op), 2)
	<-h.done
	defer runtime.KeepAlive(h)
	runtime.KeepAlive(&params)
	h.mu.Lock()
	client, herr := h.client, h.err
	h.mu.Unlock()
	if herr != nil {
		return 0, herr
	}
	if client == 0 {
		return 0, errors.New("activation returned nil IAudioClient")
	}
	return client, nil
}

// rmsAt 取某一路在 [start, start+frames) 的 RMS，仅用于调试输出。
func rmsAt(s *mixSource, start, frames int64) float64 {
	var sum float64
	var n int64
	for i := int64(0); i < frames; i++ {
		l, r, ok := s.sample(start + i)
		if !ok {
			continue
		}
		sum += float64(l*l + r*r)
		n++
	}
	if n == 0 {
		return 0
	}
	return math.Sqrt(sum / float64(n) / 2)
}
