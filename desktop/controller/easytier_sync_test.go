package controller

import (
	"strings"
	"testing"
)

func TestBuildEasytierHintReady(t *testing.T) {
	config := DefaultConfig()
	config.Https = true
	config.Port = 3333
	config.BindHost = "::"

	hint := buildEasytierHint(config, "10.126.126.1/24", "zviewer-test", "secret-1",
		[]string{" tcp://192.168.1.10:11010 ", "", "tcp://192.168.1.10:11010"})
	if !hint.Ready {
		t.Fatalf("期望就绪，实际=%+v", hint)
	}
	if hint.HostVirtualIP != "10.126.126.1" {
		t.Fatalf("虚拟 IP=%q，应去掉掩码", hint.HostVirtualIP)
	}
	if hint.HostPort != 3333 || hint.Scheme != "https" {
		t.Fatalf("端口/协议=%d/%q", hint.HostPort, hint.Scheme)
	}
	if hint.AccessURL != "https://10.126.126.1:3333/" {
		t.Fatalf("访问地址=%q", hint.AccessURL)
	}
	if hint.NetworkSecret != "secret-1" || hint.NetworkName != "zviewer-test" {
		t.Fatalf("网络凭据错误: %+v", hint)
	}
}

func TestBuildEasytierHintNotReadyCases(t *testing.T) {
	base := DefaultConfig()
	base.Https = false
	base.Port = 3333
	base.BindHost = "0.0.0.0"

	cases := []struct {
		name   string
		mutate func(*Config)
		ip     string
		secret string
		want   string
	}{
		{"只监听回环", func(c *Config) { c.BindHost = "127.0.0.1" }, "10.0.0.2", "sec", "回环"},
		{"虚拟 IP 为空", func(c *Config) {}, "", "sec", "尚未分配"},
		{"虚拟 IP 为 IPv6", func(c *Config) {}, "fd00::2", "sec", "尚未分配"},
		{"缺少密钥", func(c *Config) {}, "10.0.0.2", "", "网络名称或密钥"},
		{"端口无效", func(c *Config) { c.Port = 0 }, "10.0.0.2", "sec", "尚未分配"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			config := base
			tc.mutate(&config)
			hint := buildEasytierHint(config, tc.ip, "zviewer-test", tc.secret, nil)
			if hint.Ready {
				t.Fatalf("不应就绪: %+v", hint)
			}
			if !strings.Contains(hint.Reason, tc.want) {
				t.Fatalf("原因=%q，期望包含 %q", hint.Reason, tc.want)
			}
		})
	}
}

func TestBuildEasytierHintHTTPDefault(t *testing.T) {
	config := DefaultConfig()
	config.Https = false
	config.BindHost = "::"
	hint := buildEasytierHint(config, "10.126.126.8", "net", "secret", nil)
	if !hint.Ready || hint.Scheme != "http" || hint.AccessURL != "http://10.126.126.8:3333/" {
		t.Fatalf("HTTP 提示=%+v", hint)
	}
}

func TestEasyTierPeersExcludeLAN192168(t *testing.T) {
	config := DefaultConfig()
	config.Mesh.Peers = []string{"tcp://192.168.1.10:11010", "tcp://ros.scpsl.com.cn:11010", "tcp://10.0.0.5:11010"}
	peers := easytierPeers(config)
	foundRos := false
	for _, peer := range peers {
		if strings.Contains(peer, "192.168.") {
			t.Fatalf("192.168 网段的对端不应下发：%s", peer)
		}
		if peer == "tcp://ros.scpsl.com.cn:11010" {
			foundRos = true
		}
	}
	if !foundRos {
		t.Fatalf("非 192.168 的用户对端应保留：%v", peers)
	}
}

func TestIsLAN192168Host(t *testing.T) {
	for _, host := range []string{"192.168.1.2", "192.168.255.255"} {
		if !isLAN192168Host(host) {
			t.Fatalf("%s 应判为 192.168 网段", host)
		}
	}
	for _, host := range []string{"192.169.1.2", "10.0.0.1", "ros.scpsl.com.cn", "2001:db8::1"} {
		if isLAN192168Host(host) {
			t.Fatalf("%s 不应判为 192.168 网段", host)
		}
	}
}
