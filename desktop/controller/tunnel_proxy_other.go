//go:build !windows

package controller

// systemProxyURL 只在 Windows 读注册表系统代理；其它平台交给环境变量代理。
func systemProxyURL() string {
	return ""
}
