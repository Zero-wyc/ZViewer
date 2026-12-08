package main

import (
	"context"
	"testing"
	"time"
)

func newTestSession(id string) (*audioSession, context.Context) {
	ctx, cancel := context.WithCancel(context.Background())
	return &audioSession{id: id, cancel: cancel, done: make(chan struct{})}, ctx
}

// stop 必须按 id 精确匹配：旧的收尾流程不能把刚起步的新会话停掉。
func TestShareAudioStateStopByID(t *testing.T) {
	s := &shareAudioState{}
	a, actx := newTestSession("session-a")
	s.current = a
	s.stop("session-b")
	if actx.Err() != nil {
		t.Fatal("stop 用了不匹配的 id，却停了当前会话")
	}
	b, bctx := newTestSession("session-b")
	s.current = b
	s.stop("session-a")
	if bctx.Err() != nil {
		t.Fatal("stop 旧 id 不该停掉当前会话")
	}
	s.stop("")
	if bctx.Err() == nil {
		t.Fatal("空 id 应该停掉当前会话")
	}
}

// 旧会话收尾（release）不能清掉新会话：结束共享后立刻再开一场就是这个顺序。
func TestShareAudioReleaseKeepsCurrent(t *testing.T) {
	s := &shareAudioState{}
	old, _ := newTestSession("old")
	newer, _ := newTestSession("new")
	s.current = newer
	s.release(old)
	if s.current != newer {
		t.Fatal("旧会话收尾把新会话清掉了")
	}
	s.release(newer)
	if s.current != nil {
		t.Fatal("当前会话收尾后应清空")
	}
}

// supersede 先取消、再等旧采集真正退出，避免两路 loopback 抢同一台设备。
func TestShareAudioSupersedeWaits(t *testing.T) {
	s := &shareAudioState{}
	old, oldctx := newTestSession("old")
	s.current = old
	go func() {
		<-oldctx.Done()
		time.Sleep(40 * time.Millisecond)
		close(old.done)
	}()
	start := time.Now()
	s.supersede(2 * time.Second)
	if oldctx.Err() == nil {
		t.Fatal("supersede 应取消旧会话")
	}
	if s.current != nil {
		t.Fatal("supersede 后应清空当前会话")
	}
	if elapsed := time.Since(start); elapsed < 35*time.Millisecond {
		t.Fatalf("supersede 应在旧会话退出后才返回，实际只用了 %v", elapsed)
	}
}
