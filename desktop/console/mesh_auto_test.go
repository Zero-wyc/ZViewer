package console

import (
	"strings"
	"testing"
)

type meshTestCipher struct{}

func (meshTestCipher) Encrypt(value string) (string, error) { return value, nil }
func (meshTestCipher) Decrypt(value string) (string, error) { return value, nil }

func TestMeshAutoCommandRejectsWithoutComponent(t *testing.T) {
	dir := t.TempDir()
	con, err := New(Options{ExeDir: dir, StateDir: dir, Root: dir, Version: "test", Cipher: meshTestCipher{}})
	if err != nil {
		t.Fatalf("创建控制台失败：%v", err)
	}
	if _, err := con.Command("mesh-auto", map[string]any{"enabled": true}); err == nil ||
		!strings.Contains(err.Error(), "请先下载 EasyTier") {
		t.Fatalf("未下载组网组件时 mesh-auto 应拒绝并提示先下载 EasyTier，得到 %v", err)
	}
	if _, err := con.Command("mesh-auto", map[string]any{}); err == nil ||
		!strings.Contains(err.Error(), "enabled") {
		t.Fatalf("缺少 enabled 参数应返回明确错误，得到 %v", err)
	}
}
