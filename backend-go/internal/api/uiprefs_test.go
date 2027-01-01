package api

import (
	"os"
	"path/filepath"
	"testing"
)

// ui-prefs.json 是「不写库」的几个界面开关的落脚点。两条约束：写回时三个字段必须全写，
// 漏一个就会在保存别的开关时把它悄悄重置回默认；老文件缺新键时按默认处理
// （语音/流量入口默认开，Live2D 角色默认关）
func TestUIPrefsRoundTrip(t *testing.T) {
	dir := t.TempDir()

	defaults := readUIPrefs(dir)
	if !defaults.ShowVoiceChatButton || !defaults.ShowTrafficPanel || defaults.Live2DEnabled {
		t.Fatalf("文件缺失时应默认开语音/流量、关闭 Live2D 角色: %+v", defaults)
	}

	// 只开角色，另外两个必须原样保留
	prefs := readUIPrefs(dir)
	prefs.Live2DEnabled = true
	if err := writeUIPrefs(dir, prefs); err != nil {
		t.Fatalf("写入失败: %v", err)
	}
	got := readUIPrefs(dir)
	if !got.Live2DEnabled {
		t.Fatal("开启状态没写进去")
	}
	if !got.ShowVoiceChatButton || !got.ShowTrafficPanel {
		t.Fatalf("往返后其它开关被改动: %+v", got)
	}

	// 缺 live2dEnabled 键的旧配置文件
	legacy := `{"showVoiceChatButton": false}`
	if err := os.WriteFile(filepath.Join(dir, uiPrefsFileName), []byte(legacy), 0o644); err != nil {
		t.Fatal(err)
	}
	parsed := readUIPrefs(dir)
	if parsed.ShowVoiceChatButton {
		t.Fatal("文件里显式的 false 被丢了")
	}
	if parsed.Live2DEnabled || !parsed.ShowTrafficPanel {
		t.Fatalf("缺失键应按默认（角色关、流量开）处理: %+v", parsed)
	}
}
