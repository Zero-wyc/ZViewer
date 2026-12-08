package main

// 共享流程诊断：房间网页跑在自己的源里，它打的日志进的是后端
// runtime/log/frontend-console.log；壳这一侧的判断（桥接缺失、对话框结果、
// StartScreenCapture 报错）没有任何地方落盘，出问题只能靠猜。
// 这里给界面开一个写文件的口子，专门记录桌面壳侧的共享决策。

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	// shareDiagMaxBytes 之后文件只保留末尾一段，避免长期开着越写越大。
	shareDiagMaxBytes = 256 << 10
	shareDiagKeep     = 64 << 10
)

var shareDiagMu sync.Mutex

// ShareDiag 追加一行桌面壳侧共享诊断日志，返回错误只用于界面提示。
func (a *App) ShareDiag(line string) error {
	if a == nil || a.stateDir == "" || line == "" {
		return nil
	}
	shareDiagMu.Lock()
	defer shareDiagMu.Unlock()
	dir := filepath.Join(a.stateDir, "logs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "share-diag.log")
	if info, err := os.Stat(path); err == nil && info.Size() > shareDiagMaxBytes {
		if data, err := os.ReadFile(path); err == nil {
			keep := data
			if len(data) > shareDiagKeep {
				keep = data[len(data)-shareDiagKeep:]
				// 从下一行开始留，免得留下半行。
				if idx := bytes.IndexByte(keep, '\n'); idx >= 0 {
					keep = keep[idx+1:]
				}
			}
			_ = os.WriteFile(path, keep, 0o600)
		}
	}
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = fmt.Fprintf(file, "%s %s\n", time.Now().Format("2006-01-02T15:04:05.000"), line)
	return err
}
