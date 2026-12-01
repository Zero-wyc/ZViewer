//go:build !windows

package netproxy

// readSystemProxy 只在 Windows 上读注册表。
//
// macOS / Linux 的系统代理没有统一读法（macOS 要跑 scutil，Linux 看桌面环境），
// 所以这两个平台只认环境变量，其余直连
func readSystemProxy() (bool, string, string, string) {
	return false, "", "", ""
}
