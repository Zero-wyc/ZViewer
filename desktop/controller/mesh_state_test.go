package controller

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fixture 来自 easytier-core 2.6.4（Windows）实测输出。
func TestParseMeshNodeFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "mesh-node.json"))
	if err != nil {
		t.Fatalf("读取 fixture 失败：%v", err)
	}
	node, err := ParseMeshNode(raw)
	if err != nil {
		t.Fatalf("解析节点状态失败：%v", err)
	}
	if node.IPv4 != "10.126.126.1/24" {
		t.Fatalf("虚拟地址解析错误：%q", node.IPv4)
	}
	if node.PeerID == "" || node.Version == "" {
		t.Fatalf("缺少 peer_id 或 version：%+v", node)
	}
	if virtualIPv4(node.IPv4) != "10.126.126.1" {
		t.Fatalf("带掩码的地址应被裁掉，得到 %q", virtualIPv4(node.IPv4))
	}
}

func TestParseMeshPeersFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "mesh-peer.json"))
	if err != nil {
		t.Fatalf("读取 fixture 失败：%v", err)
	}
	peers, err := ParseMeshPeers(raw)
	if err != nil {
		t.Fatalf("解析对端列表失败：%v", err)
	}
	if len(peers) != 2 {
		t.Fatalf("应有 2 个对端，得到 %d", len(peers))
	}
	if !peers[0].Self || peers[1].Self {
		t.Fatal("cost=Local 的应标记为本机，且只有一个本机")
	}
	if !peers[1].Direct || peers[1].Cost != "p2p" {
		t.Fatalf("p2p 应视为直连：%+v", peers[1])
	}
	if peers[1].Latency != "0.09" || peers[1].Tunnel != "tcp" {
		t.Fatalf("对端延迟或通道解析错误：%+v", peers[1])
	}
	// "-" 之类的占位符要原样保留，界面据此显示「—」。
	if peers[0].Latency != "-" {
		t.Fatalf("本机延迟占位符应保留，得到 %q", peers[0].Latency)
	}
}

func TestParseMeshPeersToleratesEmpty(t *testing.T) {
	peers, err := ParseMeshPeers([]byte("[]"))
	if err != nil {
		t.Fatalf("空对端列表不应报错：%v", err)
	}
	if len(peers) != 0 {
		t.Fatalf("空对端列表应返回 0 条，得到 %d", len(peers))
	}
	if _, err := ParseMeshNode([]byte("not json")); err == nil {
		t.Fatal("非法输出应报错")
	}
}

func TestMeshAccessURL(t *testing.T) {
	cases := []struct {
		ip     string
		port   int
		https  bool
		expect string
	}{
		{"10.126.126.1/24", 3333, false, "http://10.126.126.1:3333/"},
		{"10.126.126.1/24", 3333, true, "https://10.126.126.1:3333/"},
		{"", 3333, false, ""},
		{"10.126.126.1", 0, false, ""},
	}
	for _, item := range cases {
		if got := MeshAccessURL(item.ip, item.port, item.https); got != item.expect {
			t.Fatalf("MeshAccessURL(%q,%d,%v) = %q，期望 %q", item.ip, item.port, item.https, got, item.expect)
		}
	}
}

func TestMeshInviteContainsCredentials(t *testing.T) {
	cfg := MeshConfig{NetworkName: "zviewer-home", Peers: []string{"tcp://1.2.3.4:11010"}}
	text := meshInvite(cfg, "s3cret", MeshStatus{VirtualIP: "10.126.126.1"}, 3333, false)
	for _, want := range []string{"zviewer-home", "s3cret", "tcp://1.2.3.4:11010", "http://10.126.126.1:3333/"} {
		if !strings.Contains(text, want) {
			t.Fatalf("邀请文本缺少 %q：\n%s", want, text)
		}
	}
}

// 入网说明/CLI 参数里同样不能出现 192.168 网段：外网（蜂窝/公网）设备连不上，
// 留在对端或接入地址里只会让 EasyTier 一直重试。
func TestMeshInviteExcludesLAN192168(t *testing.T) {
	cfg := MeshConfig{NetworkName: "zviewer-home", ListenPort: 11010,
		Peers: []string{"tcp://192.168.1.10:11010", "tcp://ros.scpsl.com.cn:11010"}}
	// 未分配虚拟 IP 时会走「接入地址」分支（本机局域网地址也可能落在 192.168）。
	text := meshInvite(cfg, "s3cret", MeshStatus{}, 3333, false)
	if strings.Contains(text, "192.168.") {
		t.Fatalf("入网说明不应包含 192.168 地址：\n%s", text)
	}
	if !strings.Contains(text, "对端地址：tcp://ros.scpsl.com.cn:11010") {
		t.Fatalf("非 192.168 的对端应保留：\n%s", text)
	}
	cliText := meshCLIInvite(cfg, "s3cret", MeshStatus{}, 3333, true)
	if strings.Contains(cliText, "192.168.") {
		t.Fatalf("CLI 入网参数不应包含 192.168 地址：\n%s", cliText)
	}
	// 只剩 192.168 对端时不输出空壳「对端地址：」行。
	onlyLAN := MeshConfig{NetworkName: "zviewer-home", ListenPort: 11010,
		Peers: []string{"tcp://192.168.1.10:11010"}}
	onlyText := meshInvite(onlyLAN, "s3cret", MeshStatus{VirtualIP: "10.126.126.1"}, 3333, false)
	if strings.Contains(onlyText, "192.168.") || strings.Contains(onlyText, "对端地址：") {
		t.Fatalf("只有 192.168 对端时不应输出对端地址行：\n%s", onlyText)
	}
}

func TestMeshCLIInviteTargetsCLI(t *testing.T) {
	cfg := MeshConfig{NetworkName: "zviewer-home", Peers: []string{"tcp://1.2.3.4:11010"}}
	text := meshCLIInvite(cfg, "s3cret", MeshStatus{VirtualIP: "10.126.126.1"}, 3333, true)
	for _, want := range []string{"一键入网参数", "网络名称：zviewer-home", "网络密钥：s3cret", "对端地址：tcp://1.2.3.4:11010", "观看地址：https://10.126.126.1:3333/", "ZViewer CLI"} {
		if !strings.Contains(text, want) {
			t.Fatalf("CLI 入网参数缺少 %q：\n%s", want, text)
		}
	}
	if strings.Contains(text, "装 EasyTier 客户端") {
		t.Fatalf("CLI 入网参数不应引导安装 EasyTier 客户端：\n%s", text)
	}
}

// 虚拟局域网访问地址必须跟随运行中的主服务：只监听回环或未入网时不下发。
func TestMeshAccessURLFollowsRunningService(t *testing.T) {
	running := MeshStatus{State: "running", VirtualIP: "10.126.126.1/24"}
	if got := meshAccessURL(Config{Port: 3333, Https: true, BindHost: "::"}, running); got != "https://10.126.126.1:3333/" {
		t.Fatalf("HTTPS 运行地址=%q", got)
	}
	if got := meshAccessURL(Config{Port: 4000, Https: false, BindHost: "0.0.0.0"}, running); got != "http://10.126.126.1:4000/" {
		t.Fatalf("HTTP 运行地址=%q", got)
	}
	if got := meshAccessURL(Config{Port: 3333, Https: true, BindHost: "127.0.0.1"}, running); got != "" {
		t.Fatalf("仅监听回环时不应下发地址，得到 %q", got)
	}
	if got := meshAccessURL(Config{Port: 3333, Https: true, BindHost: "::"}, MeshStatus{State: "stopped", VirtualIP: "10.126.126.1"}); got != "" {
		t.Fatalf("组网未运行时不应下发地址，得到 %q", got)
	}
}
