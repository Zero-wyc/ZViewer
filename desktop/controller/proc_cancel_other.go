//go:build !windows

package controller

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// Unix 下上下文取消先发 SIGTERM，给 cloudflared 留出优雅退出时间；
// 超过 WaitDelay 仍未退出时由 CommandContext 强制 SIGKILL。
func configureProcessCancel(cmd *exec.Cmd) {
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return os.ErrProcessDone
		}
		err := cmd.Process.Signal(syscall.SIGTERM)
		if errors.Is(err, os.ErrProcessDone) || errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	cmd.WaitDelay = 5 * time.Second
}
