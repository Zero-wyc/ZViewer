//go:build windows

package updater

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// spawnScript 以 detached 方式拉起更新脚本
//
// 脚本第一步就是 taskkill 掉本进程，留在同一进程组或控制台里会连脚本一起被收走：
// CREATE_NEW_PROCESS_GROUP 脱离 Ctrl+C 传播，DETACHED_PROCESS 不共享控制台窗口
//
// 不用 cmd /c start：start 会多包一层中转进程，taskkill /IM cmd.exe 容易误伤，也拿不到退出码
func spawnScript(isWindows bool, scriptPath, root string, env []string) error {
	cmd := exec.Command("cmd", "/c", scriptPath)
	cmd.Dir = root
	if len(env) > 0 {
		// 安装脚本靠这批变量拿安装目录、临时目录、模式，不继承会直接退出
		cmd.Env = env
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS,
		HideWindow:    true,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	// 父进程随即会被脚本杀掉，不 Release 会留下等不到的僵尸句柄
	return cmd.Process.Release()
}
