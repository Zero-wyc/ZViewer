package controller

import (
	"archive/zip"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// newAutoTestController 构造一个只带配置与组网管理器的最小控制器，用于自动组网单测。
func newAutoTestController(t *testing.T) (*Controller, *Store, string) {
	t.Helper()
	store, dir := newMeshTestStore(t)
	manager := NewMeshManager(dir, filepath.Join(dir, "mesh"), "",
		func(*Proc, string) error { return nil }, func(string, string, string) {}, func() {})
	return &Controller{dir: dir, store: store, mesh: manager}, store, dir
}

func TestMeshPeerModeValidationAndMerge(t *testing.T) {
	if DefaultMeshConfig().PeerMode != "auto" || !DefaultMeshConfig().Enabled {
		t.Fatalf("默认应开启自动组网并自动选择服务器，得到 %+v", DefaultMeshConfig())
	}
	// 旧配置没有 peerMode 字段：按新的默认值走自动选择。
	cfg, err := NormalizeMesh(map[string]any{}, DefaultMeshConfig(), false, nil)
	if err != nil {
		t.Fatalf("未预期的错误：%v", err)
	}
	if cfg.PeerMode != "auto" {
		t.Fatalf("缺省应为 auto，得到 %q", cfg.PeerMode)
	}
	if !cfg.Enabled {
		t.Fatal("缺省应保持自动组网开启")
	}
	cfg, err = NormalizeMesh(map[string]any{"peerMode": "auto"}, DefaultMeshConfig(), false, nil)
	if err != nil {
		t.Fatalf("auto 应被接受：%v", err)
	}
	if cfg.PeerMode != "auto" {
		t.Fatalf("peerMode 应为 auto，得到 %q", cfg.PeerMode)
	}
	if _, err := NormalizeMesh(map[string]any{"peerMode": "fastest"}, DefaultMeshConfig(), false, nil); err == nil {
		t.Fatal("非法 peerMode 应被拒绝")
	}
	if _, err := NormalizeMesh(map[string]any{"peerMode": float64(1)}, DefaultMeshConfig(), false, nil); err == nil {
		t.Fatal("非字符串 peerMode 应被拒绝")
	}

	// mergeMeshMap 补丁只改提交的字段，未提交时保留当前 peerMode。
	merged := mergeMeshMap(MeshConfig{PeerMode: "auto"}, map[string]any{"networkName": "zviewer-home"})
	if merged["peerMode"] != "auto" {
		t.Fatalf("未提交 peerMode 时应保留当前值：%v", merged["peerMode"])
	}
	merged = mergeMeshMap(MeshConfig{PeerMode: "manual"}, map[string]any{"peerMode": "auto"})
	if merged["peerMode"] != "auto" {
		t.Fatalf("提交 peerMode 时应覆盖：%v", merged["peerMode"])
	}

	// 走完整保存链路后落盘，并能从 settings.json 重新读回。
	store, dir := newMeshTestStore(t)
	secret := "mesh-network-secret"
	if _, err := store.SaveMesh(map[string]any{"networkName": "zviewer-home", "peerMode": "auto"}, &secret); err != nil {
		t.Fatalf("保存 peerMode 失败：%v", err)
	}
	if store.Value.Mesh.PeerMode != "auto" {
		t.Fatalf("保存后 peerMode 应为 auto：%+v", store.Value.Mesh)
	}
	reopened, err := NewStore(dir, dir, plainCipher{})
	if err != nil {
		t.Fatalf("重新读取配置失败：%v", err)
	}
	if reopened.Value.Mesh.PeerMode != "auto" {
		t.Fatalf("重新读取后 peerMode 应为 auto，得到 %q", reopened.Value.Mesh.PeerMode)
	}
}

func TestNewStoreDefaultsAutoMeshEnabled(t *testing.T) {
	store, _ := newMeshTestStore(t)
	if !store.Value.Mesh.Enabled {
		t.Fatal("全新配置的自动组网应默认开启")
	}
	if store.Value.Mesh.PeerMode != "auto" {
		t.Fatalf("全新配置的服务器方式应默认为 auto，得到 %q", store.Value.Mesh.PeerMode)
	}
}

func TestApplyAutoMeshPeerPicksFastest(t *testing.T) {
	c, store, _ := newAutoTestController(t)
	secret := "mesh-network-secret"
	if _, err := store.SaveMesh(map[string]any{
		"mode":        "form",
		"networkName": "zviewer-home",
		"peerMode":    "auto",
		"peers":       []any{"tcp://old.example:11010"},
	}, &secret); err != nil {
		t.Fatalf("准备配置失败：%v", err)
	}
	probed := []string{}
	c.meshPeerProbe = func(list []string) []MeshPeerProbe {
		probed = list
		return []MeshPeerProbe{
			{URI: "tcp://dead.example:11010", State: "fail", Reason: "连接超时"},
			{URI: "tcp://slow.example:11010", State: "ok", LatencyMs: 90},
			{URI: "tcp://fast.example:11010", State: "ok", LatencyMs: 12},
			{URI: "tcp://unknown.example:11010", State: "unknown"},
		}
	}
	if err := c.applyAutoMeshPeer(context.Background()); err != nil {
		t.Fatalf("自动选最快失败：%v", err)
	}
	if len(probed) != len(MeshPublicPeers()) {
		t.Fatalf("应探测内置公共中继候选，得到 %v", probed)
	}
	peers := store.Value.Mesh.Peers
	if len(peers) != 1 || peers[0] != "tcp://fast.example:11010" {
		t.Fatalf("应只写入延迟最低的一个节点，得到 %v", peers)
	}
}

func TestApplyAutoMeshPeerKeepsPeersWhenAllUnreachable(t *testing.T) {
	c, store, _ := newAutoTestController(t)
	secret := "mesh-network-secret"
	if _, err := store.SaveMesh(map[string]any{
		"mode":        "form",
		"networkName": "zviewer-home",
		"peerMode":    "auto",
		"peers":       []any{"tcp://keep.example:11010"},
	}, &secret); err != nil {
		t.Fatalf("准备配置失败：%v", err)
	}
	c.meshPeerProbe = func(list []string) []MeshPeerProbe {
		out := make([]MeshPeerProbe, len(list))
		for i, uri := range list {
			out[i] = MeshPeerProbe{URI: uri, State: "fail", Reason: "连接超时"}
		}
		return out
	}
	if err := c.applyAutoMeshPeer(context.Background()); err != nil {
		t.Fatalf("全部不可达时不应返回错误：%v", err)
	}
	peers := store.Value.Mesh.Peers
	if len(peers) != 1 || peers[0] != "tcp://keep.example:11010" {
		t.Fatalf("全部不可达时应保留原 peers，得到 %v", peers)
	}
}

func TestApplyAutoMeshPeerSkipsManualAndConfig(t *testing.T) {
	c, store, _ := newAutoTestController(t)
	secret := "mesh-network-secret"
	if _, err := store.SaveMesh(map[string]any{
		"mode":        "form",
		"networkName": "zviewer-home",
		"peerMode":    "manual",
		"peers":       []any{"tcp://manual.example:11010"},
	}, &secret); err != nil {
		t.Fatalf("准备配置失败：%v", err)
	}
	called := false
	c.meshPeerProbe = func(list []string) []MeshPeerProbe {
		called = true
		return []MeshPeerProbe{{URI: "tcp://fast.example:11010", State: "ok", LatencyMs: 1}}
	}
	if err := c.applyAutoMeshPeer(context.Background()); err != nil {
		t.Fatal(err)
	}
	if called {
		t.Fatal("manual 模式不应探测公共中继")
	}
	if peers := store.Value.Mesh.Peers; len(peers) != 1 || peers[0] != "tcp://manual.example:11010" {
		t.Fatalf("manual 模式不应改动 peers：%v", peers)
	}

	// 配置文件模式的对端来自用户 TOML，即使 peerMode=auto 也不探测/写回配置。
	if _, err := store.SaveMesh(map[string]any{"mode": "config", "peerMode": "auto"}, nil); err != nil {
		t.Fatalf("切到配置文件模式失败：%v", err)
	}
	called = false
	if err := c.applyAutoMeshPeer(context.Background()); err != nil {
		t.Fatal(err)
	}
	if called {
		t.Fatal("配置文件模式不应探测公共中继")
	}
}

func TestSetAutoMeshRejectsMissingComponent(t *testing.T) {
	c, store, _ := newAutoTestController(t)
	// 没往 mesh 目录放 easytier-core / cli：Available=false。
	status, err := c.SetAutoMesh(true)
	if err == nil || !strings.Contains(err.Error(), "请先下载 EasyTier") {
		t.Fatalf("组件未下载时应返回含「请先下载 EasyTier」的错误，得到 %v", err)
	}
	if status.Available {
		t.Fatalf("组件未下载时状态不应为 available：%+v", status)
	}
	if !store.Value.Mesh.Enabled {
		t.Fatal("自动组网默认开启，组件缺失时也不应丢掉这个默认状态")
	}
}

func TestEnsureMeshDefaultsFillsMissingFields(t *testing.T) {
	c, store, _ := newAutoTestController(t)
	changed, err := c.ensureMeshDefaults()
	if err != nil {
		t.Fatalf("自动补齐入网参数失败：%v", err)
	}
	if !changed {
		t.Fatal("首次调用应补齐并返回 changed=true")
	}
	mesh := store.Value.Mesh
	if mesh.NetworkName == "" {
		t.Fatal("应自动生成网络名称")
	}
	if _, err := normalizeFixedMeshIPv4(mesh.FixedIPv4); err != nil || mesh.FixedIPv4 == "" {
		t.Fatalf("应自动生成宿主固定虚拟 IP，得到 %q（%v）", mesh.FixedIPv4, err)
	}
	if mesh.PeerMode != "auto" {
		t.Fatalf("补齐参数不应改动 peerMode，得到 %q", mesh.PeerMode)
	}
	secret, err := store.MeshSecret()
	if err != nil || secret == "" || MeshSecretValid(secret) != nil {
		t.Fatalf("应自动生成合法网络密钥，得到 %q（%v）", secret, err)
	}
	// 第二次调用：字段齐全，不再改写。
	changed, err = c.ensureMeshDefaults()
	if err != nil || changed {
		t.Fatalf("字段齐全时不应再改动：changed=%v err=%v", changed, err)
	}
}

func TestMeshSpecForPlatform(t *testing.T) {
	linux := meshSpecForPlatform("linux", "amd64")
	if linux.File != "easytier-linux-x86_64-v2.6.4.zip" {
		t.Fatalf("Linux 组件文件名不对：%q", linux.File)
	}
	wantGitHub := "https://github.com/EasyTier/EasyTier/releases/download/v2.6.4/easytier-linux-x86_64-v2.6.4.zip"
	if linux.GitHub != wantGitHub {
		t.Fatalf("Linux 官方地址不对：%q", linux.GitHub)
	}
	if len(linux.Files) != 2 || linux.Files[0] != "easytier-core" || linux.Files[1] != "easytier-cli" {
		t.Fatalf("Linux 只应解出 core/cli：%v", linux.Files)
	}
	if !linux.NoMirror || linux.mirrorURL() != wantGitHub {
		t.Fatalf("Linux 应回退官方地址：NoMirror=%v mirror=%q", linux.NoMirror, linux.mirrorURL())
	}
	sources := componentSources(linux)
	if len(sources) != 1 || sources[0] != wantGitHub {
		t.Fatalf("Linux 下载来源应去重为官方地址：%v", sources)
	}

	win := meshSpecForPlatform("windows", "amd64")
	if win.File != "easytier-windows-x86_64-v2.6.4.zip" || win.NoMirror {
		t.Fatalf("Windows 规格应保持不变：%+v", win)
	}
	if !strings.Contains(win.mirrorURL(), "api.gitcode.com") || !strings.Contains(win.mirrorURL(), win.File) {
		t.Fatalf("Windows 仍应优先 GitCode 组件库：%q", win.mirrorURL())
	}
	if got := len(win.Files); got != 5 {
		t.Fatalf("Windows 应解出 5 个运行文件，得到 %d", got)
	}

	arm := meshSpecForPlatform("linux", "arm64")
	if !strings.Contains(arm.File, "aarch64") || !strings.HasPrefix(arm.GitHub, "https://github.com/EasyTier/EasyTier/releases/") {
		t.Fatalf("linux/arm64 规格不对：%+v", arm)
	}
}

func TestMeshManagerBinaryNamesFollowPlatform(t *testing.T) {
	root := t.TempDir()
	manager := NewMeshManager(root, filepath.Join(root, "state"), "",
		func(*Proc, string) error { return nil }, func(string, string, string) {}, func() {})
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	if got := filepath.Base(manager.corePath()); got != "easytier-core"+suffix {
		t.Fatalf("corePath=%q，期望 easytier-core%s", got, suffix)
	}
	if got := filepath.Base(manager.cliPath()); got != "easytier-cli"+suffix {
		t.Fatalf("cliPath=%q，期望 easytier-cli%s", got, suffix)
	}
}

func TestMeshComponentInstalledUsesPlatformBinaries(t *testing.T) {
	root := t.TempDir()
	c := &Controller{root: root, dir: root}
	c.mesh = NewMeshManager(root, filepath.Join(root, "mesh"), "",
		func(*Proc, string) error { return nil }, func(string, string, string) {}, func() {})
	if err := os.MkdirAll(filepath.Dir(c.mesh.corePath()), 0o755); err != nil {
		t.Fatal(err)
	}
	if c.componentInstalled(meshSpec) {
		t.Fatal("未放组件时不应算已安装")
	}
	for _, path := range []string{c.mesh.corePath(), c.mesh.cliPath()} {
		if err := os.WriteFile(path, []byte("bin"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if !c.componentInstalled(meshSpec) {
		t.Fatal("按平台文件名放入 core/cli 后应算已安装")
	}
	if status := c.componentStatus(meshSpec); !status.Available || status.State != "ready" {
		t.Fatalf("组件状态应为 ready：%+v", status)
	}
}

func TestExtractComponentZipMarksExecutables(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 不依赖可执行位")
	}
	dir := t.TempDir()
	archive := filepath.Join(dir, "easytier-linux.zip")
	file, err := os.Create(archive)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	for _, name := range []string{"easytier-linux-x86_64/easytier-core", "easytier-linux-x86_64/easytier-cli", "easytier-linux-x86_64/easytier-web"} {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte("bin:" + filepath.Base(name))); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "mesh")
	spec := meshSpecForPlatform("linux", "amd64")
	if err := extractComponentZip(archive, target, spec.Files); err != nil {
		t.Fatalf("解压 Linux 组件失败：%v", err)
	}
	for _, name := range spec.Files {
		info, err := os.Stat(filepath.Join(target, name))
		if err != nil {
			t.Fatalf("缺少 %s：%v", name, err)
		}
		if info.Mode()&0o111 == 0 {
			t.Fatalf("%s 应带可执行位，mode=%v", name, info.Mode())
		}
	}
	if _, err := os.Stat(filepath.Join(target, "easytier-web")); !os.IsNotExist(err) {
		t.Fatal("官方包里的 easytier-web 不应被解出")
	}
}
