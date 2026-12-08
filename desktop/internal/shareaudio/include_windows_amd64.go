//go:build windows && amd64

package shareaudio

// 多进程「仅指定」：一次进程环回只能 include 一棵进程树，
// 所以「只共享这几个程序」= 把每棵进程树的采集按样本相加。
//
// 和「排除多个进程」不同，这里几路之间互不重叠，不需要互相关标定：
// 只要按各自的样本计数对齐，静音段补零，加起来就是这几棵树混出来的声音。

import (
	"context"
	"errors"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// captureMultiInclude 只采集给定 pid 的进程树并把它们混成一路。
func captureMultiInclude(ctx context.Context, pids []uint32, ready func(), emit func([]byte)) error {
	if len(pids) == 0 {
		return errors.New("multi include requires at least one PID")
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hr, _, _ := coInitializeEx.Call(0, coinitMultithreaded|coinitDisableOLE1DDE)
	if failed(hr) {
		return hresult(hr)
	}
	defer coUninitialize.Call()

	sources := make([]*mixSource, 0, len(pids))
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

	for _, pid := range pids {
		src, err := newProcessMixSource(pid)
		if err != nil {
			// 进程刚好退出：跳过它，别让整条链路失败
			continue
		}
		sources = append(sources, src)
	}
	if len(sources) == 0 {
		return errors.New("no selected process could be captured")
	}
	for _, s := range sources {
		if err := startMixSource(s); err != nil {
			return err
		}
	}
	if ready != nil {
		ready()
	}
	return mixIncludeLoop(ctx, sources, emit)
}

// mixIncludeLoop 把几路进程树的声音相加后按 20ms 一块输出。
//
// 输出节奏跟真实时间走，而不是「等每一路都攒够」：谁还没出声就先算静音。
// 页面的音轨从一开始就有数据，某个程序静音也不会卡住整条链路。
func mixIncludeLoop(ctx context.Context, sources []*mixSource, emit func([]byte)) error {
	var out int64
	loopStart := time.Now()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	buf := make([]byte, mixBlockFrames*4)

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
				s.fillSilence(s.end + 480) // 按 10ms 静音推进，别让一路卡住时间轴
			}
			// 晚开始的进程：把它的时间轴直接补到当前输出位置。
			// 不补的话它的样本永远落在 out 后面，整条流会变成纯静音。
			if s.started && s.end < out-mixKeepFrames {
				s.fillSilence(out)
			}
		}
		// 只补到「已经过去的时间」，绝不提前推进：早先按 tick 无条件加块，
		// 输出会跑到真实时间前面，晚出声的进程就再也追不上了。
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
