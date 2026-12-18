package console

import "testing"

func TestSetQuittingClosesStopChannelOnce(t *testing.T) {
	c := &Console{done: make(chan struct{})}
	c.SetQuitting()
	select {
	case <-c.done:
	default:
		t.Fatal("SetQuitting 后后台任务停止通道应立即关闭")
	}
	c.SetQuitting() // 重复调用不能因重复关闭 channel panic
	// 未初始化的零值 Console 也不能 panic（测试/旧构造路径兼容）。
	(&Console{}).SetQuitting()
}
