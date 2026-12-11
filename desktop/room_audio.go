package main

import (
	"context"
	"encoding/base64"
	"errors"
	"sync"
	"time"
	"zviewer/desktop/internal/shareaudio"
)

// audioSession 是一次音频采集的句柄。用独立结构而不是共享字段，
// 是为了让「旧采集收尾」不会误伤「新采集」——上一版共用一个 cancel 字段，
// 旧 goroutine 结束时会把刚起步的新会话一起清掉。
type audioSession struct {
	id     string
	cancel context.CancelFunc
	done   chan struct{}
}

func (s *audioSession) stop() {
	s.cancel()
}

// shareAudioState 保证同一时间只有一路音频采集：设备、混音缓冲都是独占的。
type shareAudioState struct {
	sync.Mutex
	current *audioSession
}

// stop 停止指定 id 的采集（id 为空表示停止当前这一路）。
// 只按 id 精确匹配，避免旧的收尾流程把新会话停掉。
func (s *shareAudioState) stop(id string) {
	s.Lock()
	session := s.current
	if session == nil || (id != "" && session.id != id) {
		s.Unlock()
		return
	}
	s.Unlock()
	session.stop()
}

// release 由采集 goroutine 收尾时调用：只有自己还是当前会话才清空。
func (s *shareAudioState) release(session *audioSession) {
	s.Lock()
	if s.current == session {
		s.current = nil
	}
	s.Unlock()
}

// supersede 结束手上的旧采集，给新请求让路：先取消，再等它真正退出
// （同一台播放设备不能同时开两路 loopback，否则新采集会启动失败）。
func (s *shareAudioState) supersede(timeout time.Duration) {
	s.Lock()
	previous := s.current
	s.current = nil
	s.Unlock()
	if previous == nil {
		return
	}
	previous.stop()
	select {
	case <-previous.done:
	case <-time.After(timeout):
	}
}

func (a *App) StopShareAudio(id string) {
	a.roomAudio.stop(id)
}

func (a *App) StartShareAudio(id, mode string, pid uint32, pids []uint32, names []string) error {
	if len(id) < 8 || len(id) > 100 {
		return errors.New("无效的共享请求")
	}
	// 按「程序」记住的选择在这里换成当前 pid：进程重启后 pid 全变，
	// 只认旧 pid 的排除列表会悄悄变空（表现为「排除完全不生效」）。
	if len(names) > 0 {
		if resolved := shareaudio.ResolveNames(names); len(resolved) > 0 {
			pids = append(resolved, pids...)
			pid = pids[0]
		}
	}
	// 上一次共享可能因为页面崩溃、结束顺序错位而没收到 stop：
	// 这里直接顶掉旧会话，避免「已有音频共享，请先停止」卡死下一次共享。
	a.roomAudio.supersede(3 * time.Second)

	ctx, cancel := context.WithCancel(a.ctx)
	session := &audioSession{id: id, cancel: cancel, done: make(chan struct{})}
	s := &a.roomAudio
	s.Lock()
	if s.current != nil {
		s.Unlock()
		cancel()
		return errors.New("已有音频共享，请先停止")
	}
	s.current = session
	s.Unlock()

	ready := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		defer close(session.done)
		var batch []byte
		err := shareaudio.Capture(ctx, mode, pid, pids, func() { close(ready) }, func(b []byte) {
			if ctx.Err() != nil {
				return
			}
			batch = append(batch, b...)
			if len(batch) >= 3840 {
				a.emitEvent("share-audio-data", id, base64.StdEncoding.EncodeToString(batch))
				batch = batch[:0]
			}
		})
		msg := ""
		if err != nil && ctx.Err() == nil {
			msg = err.Error()
		}
		s.release(session)
		a.emitEvent("share-audio-ended", id, msg)
		done <- err
	}()
	select {
	case <-ready:
		return nil
	case err := <-done:
		return err
	case <-time.After(8 * time.Second):
		cancel()
		return errors.New("音频设备启动超时")
	}
}
