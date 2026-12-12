package controller

import "testing"

// 窗口背景材质：老配置没有这个键时保持默认云母；认识的别名要收敛到四个值；
// 不认识的值或错类型不能让保存设置整体失败——它是外观字段，保留默认即可。
func TestWindowBackdropConfig(t *testing.T) {
	base := map[string]any{
		"port": "3333", "rtmpPort": "3334", "flvPort": "3335", "livekitTcpPort": "3337",
		"bindHost": "::", "https": false, "updateProxyUrl": "",
		"cloudflaredSource": cloudflaredSourceGitCode,
	}

	config, err := Validate(base)
	if err != nil || config.WindowBackdrop != WindowBackdropMica {
		t.Fatalf("老配置必须默认云母：%q, %v", config.WindowBackdrop, err)
	}

	for input, want := range map[string]string{
		"off":      WindowBackdropOff,
		"none":     WindowBackdropOff,
		"mica":     WindowBackdropMica,
		"MICA":     WindowBackdropMica,
		"mica-alt": WindowBackdropMicaAlt,
		"tabbed":   WindowBackdropMicaAlt,
		"acrylic":  WindowBackdropAcrylic,
	} {
		patch := map[string]any{}
		for key, value := range base {
			patch[key] = value
		}
		patch["windowBackdrop"] = input
		cfg, err := Validate(patch)
		if err != nil {
			t.Fatalf("Validate(%q) 失败: %v", input, err)
		}
		if cfg.WindowBackdrop != want {
			t.Fatalf("Validate(%q) = %q，期望 %q", input, cfg.WindowBackdrop, want)
		}
	}

	for _, invalid := range []any{"glassy", 42, nil, true} {
		patch := map[string]any{}
		for key, value := range base {
			patch[key] = value
		}
		patch["windowBackdrop"] = invalid
		cfg, err := Validate(patch)
		if err != nil {
			t.Fatalf("外观字段不该让保存失败（%v）：%v", invalid, err)
		}
		if cfg.WindowBackdrop != WindowBackdropMica {
			t.Fatalf("非法值 %v 应保留默认云母，实际 %q", invalid, cfg.WindowBackdrop)
		}
	}
}
