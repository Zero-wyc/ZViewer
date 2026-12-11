//go:build !windows
package main
import "errors"
func enumerateScreenShareSources() ([]map[string]any, error) { return nil, errors.New("屏幕共享源枚举仅支持 Windows 桌面壳") }
