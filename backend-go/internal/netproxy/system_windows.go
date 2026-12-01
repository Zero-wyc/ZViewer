//go:build windows

package netproxy

import "golang.org/x/sys/windows/registry"

// internetSettingsKey 是 IE / 系统代理所在的注册表位置。
//
// Clash、v2rayN、Shadowsocks 的「设置为系统代理」和浏览器的代理设置都读写这里
const internetSettingsKey = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`

// readSystemProxy 读取系统代理设置。
//
// 只读 HKCU：系统代理是每用户的设置，HKLM 那份是 IE 的旧默认值。
//
// 返回 pac（AutoConfigURL）供调用方判断：PAC 是脚本，Go 里无法求值，
// 有 PAC 但没 ProxyServer 时只能直连
func readSystemProxy() (enabled bool, server, override, pac string) {
	key, err := registry.OpenKey(registry.CURRENT_USER, internetSettingsKey, registry.QUERY_VALUE)
	if err != nil {
		return false, "", "", ""
	}
	defer key.Close()

	if value, _, err := key.GetIntegerValue("ProxyEnable"); err == nil {
		enabled = value != 0
	}
	server, _, _ = key.GetStringValue("ProxyServer")
	override, _, _ = key.GetStringValue("ProxyOverride")
	pac, _, _ = key.GetStringValue("AutoConfigURL")
	return enabled, server, override, pac
}
