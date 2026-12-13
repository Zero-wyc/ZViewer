//go:build windows && amd64

package screencap

import (
	"errors"
	"testing"
	"time"
)

// TestNextGPURetryDelay 盯住退避曲线：GPU 通路失败只让这条通路歇一会儿，
// 等待时间先快后慢、30 秒封顶，永远不回到「整场不再重试」。
func TestNextGPURetryDelay(t *testing.T) {
	want := []time.Duration{
		500 * time.Millisecond,
		1 * time.Second,
		2 * time.Second,
		4 * time.Second,
		8 * time.Second,
		16 * time.Second,
		30 * time.Second,
		30 * time.Second,
	}
	var got time.Duration
	for i, expect := range want {
		got = nextGPURetryDelay(got)
		if got != expect {
			t.Fatalf("step %d: got %v, want %v", i, got, expect)
		}
	}
	// 负数/异常输入也要落在第一个台阶上，不能返回 0（那等于每帧都重试）。
	if got := nextGPURetryDelay(-time.Second); got != gpuRetryFirst {
		t.Fatalf("negative input: got %v, want %v", got, gpuRetryFirst)
	}
}

// TestWGCStateRearm 校验「整场放弃」能被清掉。noteFailure 攒够 wgcMaxFailures
// 次就会把 WGC 标成 disabled，以前这意味着采集剩下的时间全在 CPU 通路上；
// 退避重试要靠 rearm 把状态恢复成「可以再开一局」。
func TestWGCStateRearm(t *testing.T) {
	s := &wgcState{strict: true, failures: wgcMaxFailures, disabled: true, lastErr: errors.New("boom"), blackRun: 7}
	s.rearm()
	if s.disabled {
		t.Fatal("rearm 之后 disabled 还是 true，重试会立刻拿到同一个错误")
	}
	if s.failures != 0 || s.lastErr != nil || !s.retryAt.IsZero() || s.blackRun != 0 {
		t.Fatalf("rearm 没把状态清干净: failures=%d lastErr=%v retryAt=%v blackRun=%d",
			s.failures, s.lastErr, s.retryAt, s.blackRun)
	}
	if s.cap != nil {
		t.Fatal("rearm 之后还挂着一个采集会话")
	}
}

// TestGPUConverterReset 校验粘性错误能被清掉：reset 之后 convert 不再直接
// 返回旧错误（这里没有真实设备，只验证错误来源已经换了）。
func TestGPUConverterReset(t *testing.T) {
	var conv gpuConverter
	conv.err = errors.New("device removed")
	if _, err := conv.convert(0, 0, 0, 4, 4, 0); !errors.Is(err, errGPUFallback) {
		t.Fatalf("粘性错误没生效: %v", err)
	}
	conv.reset()
	if conv.err != nil {
		t.Fatalf("reset 之后 err 还留着: %v", conv.err)
	}
	if conv.conv != nil {
		t.Fatal("reset 之后还挂着一个转换器")
	}
}
