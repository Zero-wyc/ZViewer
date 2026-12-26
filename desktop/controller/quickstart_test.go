package controller

import (
	"context"
	"strings"
	"testing"
)

func TestAutoFixedMeshIPv4(t *testing.T) {
	first := autoFixedMeshIPv4("zviewer-test")
	second := autoFixedMeshIPv4("zviewer-test")
	if first != second {
		t.Fatalf("同一主机与网络应稳定得到同一地址：%q vs %q", first, second)
	}
	if !strings.HasPrefix(first, "10.126.126.") || !strings.HasSuffix(first, "/24") {
		t.Fatalf("地址应落在 EasyTier 默认虚拟网段：%q", first)
	}
	if _, err := normalizeFixedMeshIPv4(first); err != nil {
		t.Fatalf("自动生成的地址应通过校验：%v", err)
	}
	other := autoFixedMeshIPv4("another-network")
	if _, err := normalizeFixedMeshIPv4(other); err != nil {
		t.Fatalf("另一网络的地址也应合法：%v", err)
	}
}

func TestQuickStartReportDefault(t *testing.T) {
	c := &Controller{}
	report := c.quickReport()
	if report.Active || report.Stopping || report.Error != "" {
		t.Fatalf("未启动时不应有活动状态：%+v", report)
	}
}

func TestComponentLabel(t *testing.T) {
	cases := map[string]string{
		componentCloudflared: "Cloudflare",
		componentMesh:        "EasyTier",
		"frpc":               "FRP",
		"unknown":            "unknown",
	}
	for input, want := range cases {
		if got := componentLabel(input); got != want {
			t.Fatalf("componentLabel(%q)=%q，期望 %q", input, got, want)
		}
	}
}

// 小白启动应自动自签本地证书并启用 HTTPS；证书已有效时复用，不重复签发。
func TestEnsureQuickConfigAutoSignsCertificate(t *testing.T) {
	dir := t.TempDir()
	store, err := NewStore(dir, dir, plainCipher{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save(map[string]any{
		"port": 3333, "rtmpPort": 3334, "flvPort": 3335, "livekitTcpPort": 3337,
		"bindHost": "127.0.0.1", "https": false, "domain": "localhost", "lanIp": "",
		"updateProxyUrl": "",
	}, nil); err != nil {
		t.Fatal(err)
	}
	certs := NewCertificates(dir, func(string, string, string) {})
	c := &Controller{dir: dir, store: store, certs: certs, backend: &Proc{}}
	c.quickActive = true
	c.quickGen = 1
	if certs.Inspect().Valid {
		t.Fatal("初始不应已有有效证书")
	}

	restart, err := c.ensureQuickConfig(context.Background(), 1)
	if err != nil {
		t.Fatalf("ensureQuickConfig 失败：%v", err)
	}
	if !restart {
		t.Fatal("主服务正在运行时切换 HTTPS 应要求重启")
	}
	if !store.Value.Https || store.Value.BindHost != "::" {
		t.Fatalf("应启用 HTTPS 并改为监听所有地址：https=%v bindHost=%q", store.Value.Https, store.Value.BindHost)
	}
	first := certs.Inspect()
	if !first.Valid {
		t.Fatal("应自动签发有效的本地自签证书")
	}

	// 再次执行：证书与配置都满足，不应再要求重启或重签。
	restart, err = c.ensureQuickConfig(context.Background(), 1)
	if err != nil {
		t.Fatalf("二次 ensureQuickConfig 失败：%v", err)
	}
	if restart {
		t.Fatal("证书与配置已满足时不应重启主服务")
	}
	if second := certs.Inspect(); second.Fingerprint != first.Fingerprint {
		t.Fatal("已有有效证书时应复用，不应重新签发")
	}
}
