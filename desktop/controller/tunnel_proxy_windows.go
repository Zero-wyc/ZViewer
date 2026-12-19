//go:build windows

package controller

import (
	"golang.org/x/sys/windows/registry"
)

// systemProxyURL 读取 Windows「Internet 选项」里配置的系统代理（Clash、v2rayN 等
// 打开「系统代理」时写在这里）。Go 的 http.ProxyFromEnvironment 只看环境变量、
// 不读注册表，所以 Quick Tunnel 建票回退需要单独读一次。
func systemProxyURL() string {
	key, err := registry.OpenKey(registry.CURRENT_USER,
		`Software\Microsoft\Windows\CurrentVersion\Internet Settings`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer key.Close()
	enabled, _, err := key.GetIntegerValue("ProxyEnable")
	if err != nil || enabled == 0 {
		return ""
	}
	server, _, err := key.GetStringValue("ProxyServer")
	if err != nil {
		return ""
	}
	return parseWindowsProxyServer(server)
}
