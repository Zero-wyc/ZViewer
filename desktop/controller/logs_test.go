package controller

import (
	"fmt"
	"testing"
)

// 运行日志保留最新 maxEventEntries 条：新的在前，超出后从尾部（最老的）丢弃。
// 顺手守住「不要每行重新分配整块切片」——容量不能随行数无限长。
func TestLogKeepsNewestEntries(t *testing.T) {
	c := &Controller{dir: t.TempDir(), events: []Event{}}
	total := maxEventEntries + 37
	for i := 0; i < total; i++ {
		c.log(fmt.Sprintf("第 %d 行", i), "backend", "INFO")
	}

	c.mu.RLock()
	defer c.mu.RUnlock()
	if len(c.events) != maxEventEntries {
		t.Fatalf("保留条数 = %d，期望 %d", len(c.events), maxEventEntries)
	}
	if got := c.events[0].Message; got != fmt.Sprintf("第 %d 行", total-1) {
		t.Fatalf("首条 = %q，期望最新的一条", got)
	}
	if got := c.events[len(c.events)-1].Message; got != fmt.Sprintf("第 %d 行", total-maxEventEntries) {
		t.Fatalf("末条 = %q，期望恰好丢掉前 %d 条", got, total-maxEventEntries)
	}
	if cap(c.events) > maxEventEntries*2 {
		t.Fatalf("切片容量 = %d，头插时不该反复扩容", cap(c.events))
	}
}
