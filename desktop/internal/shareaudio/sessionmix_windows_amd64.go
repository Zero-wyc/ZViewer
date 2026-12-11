//go:build windows && amd64

package shareaudio

// 「排除指定程序」= 不抓系统混音再相减，而是照 OBS「系统声音（排除程序）」
// 插件的做法：枚举所有正在出声的音频会话，把没被排除的那些程序逐个按进程环回
// 采集，再相加。
//
// 为什么不用相减：进程环回与系统环回之间没有固定延迟（实测 17–26ms，而且会缓慢
// 漂移），相减一旦错位就是把同一段声音叠两次——用户听到的正是「排除后反而多一份」。
// 逐个采集则完全不需要对齐：几路是不同内容，叠加上去相位无所谓。

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	iidIMMDeviceCollection       = "0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"
	iidIAudioSessionManager2     = "77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"
	iidIAudioSessionEnumerator   = "E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"
	iidIAudioSessionControl2     = "BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"
	deviceStateActive          = 0x1
	sessionRefreshInterval     = 700 * time.Millisecond
)

// sessionPids 枚举所有活动回放设备上的音频会话，返回正在出声（或有会话）的进程 pid。
// 系统提示音不属于任何进程（pid=0），这里跳过。
func sessionPids() []uint32 {
	clsid := guidValue(clsidMMDeviceEnumerator)
	iid := guidValue(iidMMDeviceEnumerator)
	var enum uintptr
	hr, _, _ := coCreateInstance.Call(uintptr(unsafe.Pointer(&clsid)), 0, clsctxInprocServer, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&enum)))
	if failed(hr) || enum == 0 {
		return nil
	}
	defer callCOM(unsafe.Pointer(enum), 2)

	var coll uintptr
	if hresult(callCOM(unsafe.Pointer(enum), 3, eDataFlowRender, deviceStateActive, uintptr(unsafe.Pointer(&coll)))) != nil || coll == 0 {
		return nil
	}
	defer callCOM(unsafe.Pointer(coll), 2)

	var devCount uint32
	if hresult(callCOM(unsafe.Pointer(coll), 3, uintptr(unsafe.Pointer(&devCount)))) != nil {
		return nil
	}
	seen := make(map[uint32]bool, 16)
	out := make([]uint32, 0, 16)
	for i := uint32(0); i < devCount; i++ {
		var dev uintptr
		if hresult(callCOM(unsafe.Pointer(coll), 4, uintptr(i), uintptr(unsafe.Pointer(&dev)))) != nil || dev == 0 {
			continue
		}
		for _, pid := range deviceSessionPids(dev) {
			if pid == 0 || seen[pid] {
				continue
			}
			seen[pid] = true
			out = append(out, pid)
		}
		callCOM(unsafe.Pointer(dev), 2)
	}
	return out
}

// deviceSessionPids 取单个设备上的会话 pid。
func deviceSessionPids(dev uintptr) []uint32 {
	iidMgr := guidValue(iidIAudioSessionManager2)
	var mgr uintptr
	if hresult(callCOM(unsafe.Pointer(dev), 3, uintptr(unsafe.Pointer(&iidMgr)), clsctxInprocServer, 0, uintptr(unsafe.Pointer(&mgr)))) != nil || mgr == 0 {
		return nil
	}
	defer callCOM(unsafe.Pointer(mgr), 2)

	var sess uintptr
	if hresult(callCOM(unsafe.Pointer(mgr), 5, uintptr(unsafe.Pointer(&sess)))) != nil || sess == 0 {
		return nil
	}
	defer callCOM(unsafe.Pointer(sess), 2)

	var n uint32
	if hresult(callCOM(unsafe.Pointer(sess), 3, uintptr(unsafe.Pointer(&n)))) != nil {
		return nil
	}
	out := make([]uint32, 0, n)
	iidCtl2 := guidValue(iidIAudioSessionControl2)
	for i := uint32(0); i < n; i++ {
		var ctl uintptr
		if hresult(callCOM(unsafe.Pointer(sess), 4, uintptr(i), uintptr(unsafe.Pointer(&ctl)))) != nil || ctl == 0 {
			continue
		}
		var ctl2 uintptr
		if hresult(callCOM(unsafe.Pointer(ctl), 0, uintptr(unsafe.Pointer(&iidCtl2)), uintptr(unsafe.Pointer(&ctl2)))) != nil || ctl2 == 0 {
			callCOM(unsafe.Pointer(ctl), 2)
			continue
		}
		var pid uint32
		if hresult(callCOM(unsafe.Pointer(ctl2), 14, uintptr(unsafe.Pointer(&pid)))) != nil {
			pid = 0
		}
		callCOM(unsafe.Pointer(ctl2), 2)
		callCOM(unsafe.Pointer(ctl), 2)
		if pid != 0 {
			out = append(out, pid)
		}
	}
	return out
}

// treePidSet 返回这些 pid 以及它们的全部子孙（进程环回按树生效，子孙也要一并排除）。
func treePidSet(roots []uint32) map[uint32]bool {
	parents := snapshotParents()
	children := make(map[uint32][]uint32, len(parents))
	for pid, ppid := range parents {
		children[ppid] = append(children[ppid], pid)
	}
	set := make(map[uint32]bool, len(roots)*2)
	queue := make([]uint32, 0, len(roots))
	for _, pid := range roots {
		if !set[pid] {
			set[pid] = true
			queue = append(queue, pid)
		}
	}
	for depth := 0; len(queue) > 0 && depth < 64; depth++ {
		next := queue[:0]
		for _, pid := range queue {
			for _, child := range children[pid] {
				if !set[child] {
					set[child] = true
					next = append(next, child)
				}
			}
		}
		queue = next
	}
	return set
}

// captureSessionExclude 采集「除了这些进程树之外的所有应用声音」。
func captureSessionExclude(ctx context.Context, excluded []uint32, ready func(), emit func([]byte)) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE)
	if failed(hr) {
		return hresult(hr)
	}
	defer coUninitialize.Call()

	clock := &mixClock{}
	excludedSet := treePidSet(excluded)
	var sources []*mixSource

	stopSource := func(s *mixSource) {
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
	defer func() {
		for _, s := range sources {
			stopSource(s)
		}
	}()

	debug := os.Getenv("ZV_MIX_DEBUG") == "1"

	// refresh 重新枚举会话：新出现的程序补进来，退出的移出去。
	// 用户在共享中途打开播放器也要能听到，反之关掉不该留下死流。
	refresh := func() {
		live := make(map[uint32]bool, len(sources))
		for _, s := range sources {
			live[s.pid] = true
		}
		for _, pid := range sessionPids() {
			if excludedSet[pid] || live[pid] || !processAlive(pid) {
				continue
			}
			src, err := newProcessMixSource(pid)
			if err != nil {
				continue
			}
			src.clock = clock
			src.appendOnly = true // 各路独立内容，按到达顺序追加即可，不需要跨流对齐
			if err := startMixSource(src); err != nil {
				stopSource(src)
				continue
			}
			src.pid = pid
			sources = append(sources, src)
			live[pid] = true
			if debug {
				fmt.Fprintf(os.Stderr, "session add pid=%d\n", pid)
			}
		}
		kept := sources[:0]
		for _, s := range sources {
			if processAlive(s.pid) {
				kept = append(kept, s)
				continue
			}
			stopSource(s)
			if debug {
				fmt.Fprintf(os.Stderr, "session drop pid=%d\n", s.pid)
			}
		}
		sources = kept
	}

	refresh()
	if ready != nil {
		ready()
	}

	var out int64
	loopStart := time.Now()
	lastRefresh := time.Now()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	buf := make([]byte, mixBlockFrames*4)

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
		if time.Since(lastRefresh) > sessionRefreshInterval {
			lastRefresh = time.Now()
			refresh()
		}
		for _, s := range sources {
			if r, _, _ := waitForSingleObject.Call(s.event, 0); r == uintptr(windows.WAIT_OBJECT_0) {
				drain(s)
			}
			if s.started && time.Since(s.lastData) > mixStallTimeout {
				s.fillSilence(s.end + 480)
			}
			// 后加入的源时间轴从 0 开始，先补到当前输出位置，否则它的样本永远落在后面。
			if s.started && s.end < out {
				s.fillSilence(out)
			}
		}
		due := int64(time.Since(loopStart).Seconds() * mixSampleRate)
		for out+mixBlockFrames <= due {
			for i := int64(0); i < mixBlockFrames; i++ {
				var l, r int32
				for _, s := range sources {
					if !s.started {
						continue
					}
					if sl, sr, ok := s.sample(out + i); ok {
						l += sl
						r += sr
					}
				}
				writeS16(buf[i*4:], l, r)
			}
			out += mixBlockFrames
			emit(append([]byte(nil), buf...))
			keep := out - mixKeepFrames
			for _, s := range sources {
				s.trim(keep)
			}
		}
	}
}

