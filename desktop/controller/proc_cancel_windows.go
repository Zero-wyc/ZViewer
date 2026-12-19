//go:build windows

package controller

import "os/exec"

// Windows 的隐藏子进程无法可靠收到 CTRL_BREAK；沿用 CommandContext 默认的
// TerminateProcess，保证停止时能确定性退出。
func configureProcessCancel(cmd *exec.Cmd) {}
