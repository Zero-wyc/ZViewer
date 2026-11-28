package stunserver

import (
	"context"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/pion/stun/v4"
)

// fakeSTUN 起一个只会答 Binding 请求的 UDP 端，反射地址由测试指定。
//
// 用它代替公共 STUN，才能验证「探测到的是对方观测到的地址」这件事，
// 而不是只验证本机能连上外网。
func fakeSTUN(t *testing.T, mapped net.IP) string {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("申请端口失败: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	go func() {
		buffer := make([]byte, 1500)
		for {
			n, from, readErr := conn.ReadFromUDP(buffer)
			if readErr != nil {
				return
			}
			raw := make([]byte, n)
			copy(raw, buffer[:n])
			request := &stun.Message{Raw: raw}
			if request.Decode() != nil || request.Type != stun.BindingRequest {
				continue
			}
			response, buildErr := stun.Build(
				stun.BindingSuccess,
				stun.NewTransactionIDSetter(request.TransactionID),
				&stun.XORMappedAddress{IP: mapped, Port: 51820},
			)
			if buildErr != nil {
				continue
			}
			_, _ = conn.WriteToUDP(response.Raw, from)
		}
	}()
	return "stun:" + conn.LocalAddr().String()
}

func TestDiscoverPublicIP(t *testing.T) {
	url := fakeSTUN(t, net.IPv4(203, 0, 113, 7))

	got, err := DiscoverPublicIP(context.Background(), []string{url}, time.Second)
	if err != nil {
		t.Fatalf("探测失败: %v", err)
	}
	if want := netip.MustParseAddr("203.0.113.7"); got != want {
		t.Fatalf("探测到 %s，期望 %s", got, want)
	}
}

// turn:/turns: 走的是 TCP，媒体面是 udp4：探到的地址不能混用。
func TestDiscoverPublicIPIgnoresNonStunURLs(t *testing.T) {
	_, err := DiscoverPublicIP(context.Background(),
		[]string{"turn:turn.example.com:3478", "turns:turn.example.com:5349"}, 50*time.Millisecond)
	if err == nil {
		t.Fatal("只给了 turn 地址时应报错")
	}
}

func TestDiscoverPublicIPTimeout(t *testing.T) {
	// 先占一个端口再关掉：发过去的包收不到应答。
	probe, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("申请端口失败: %v", err)
	}
	silent := "stun:" + probe.LocalAddr().String()
	_ = probe.Close()

	started := time.Now()
	if _, err := DiscoverPublicIP(context.Background(), []string{silent}, 80*time.Millisecond); err == nil {
		t.Fatal("没有应答时应报错")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("超时控制失效，等了 %s", elapsed)
	}
}

func TestUsablePublicAddr(t *testing.T) {
	cases := []struct {
		addr string
		want bool
	}{
		{"203.0.113.7", true},
		{"172.17.0.2", false},
		{"10.0.0.5", false},
		{"192.168.1.10", false},
		{"127.0.0.1", false},
		{"169.254.10.1", false},
		{"0.0.0.0", false},
	}
	for _, testCase := range cases {
		if got := UsablePublicAddr(netip.MustParseAddr(testCase.addr)); got != testCase.want {
			t.Errorf("UsablePublicAddr(%s) = %v，期望 %v", testCase.addr, got, testCase.want)
		}
	}
}
