package controller

import (
	"strings"
	"testing"
)

func TestAppendRedactionSkipsShortAndDuplicate(t *testing.T) {
	list := appendRedaction(nil, "abc")
	if len(list) != 0 {
		t.Fatalf("过短的值不应加入脱敏列表：%v", list)
	}
	list = appendRedaction(list, "secret-token")
	list = appendRedaction(list, "secret-token")
	if len(list) != 1 {
		t.Fatalf("重复值不应重复追加：%v", list)
	}
}

func TestSanitizeHidesRegisteredToken(t *testing.T) {
	c := &Controller{redactions: []string{"desktop-token-123456"}}
	out := c.sanitize("request header desktop-token-123456 leaked")
	if strings.Contains(out, "desktop-token-123456") {
		t.Fatalf("脱敏后仍包含令牌：%q", out)
	}
	if !strings.Contains(out, "[已隐藏]") {
		t.Fatalf("应替换为脱敏占位：%q", out)
	}
}
