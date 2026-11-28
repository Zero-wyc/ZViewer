package stunserver

import (
	"context"
	"net"
	"net/netip"
	"strings"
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
	return fakeSTUNWith(t, func(from *net.UDPAddr) *stun.XORMappedAddress {
		return &stun.XORMappedAddress{IP: mapped, Port: 51820}
	})
}

// fakeSTUNObserver 把请求方的真实来源地址原样反射回去（和真 STUN 一样）。
//
// 用它才能验证「源端口保住了」：探测返回值里的端口就是客户端 socket 的端口。
func fakeSTUNObserver(t *testing.T) string {
	t.Helper()
	return fakeSTUNWith(t, func(from *net.UDPAddr) *stun.XORMappedAddress {
		return &stun.XORMappedAddress{IP: from.IP, Port: from.Port}
	})
}

func fakeSTUNWith(t *testing.T, mapped func(*net.UDPAddr) *stun.XORMappedAddress) string {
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
				mapped(from),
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

// 从媒体端口探测时，返回的端口必须是那个端口——它就是「公网看到的
// 媒体端口」，和本机端口不同号说明端口映射错了，远端一定连不上。
func TestProbeEndpointReportsMappedPort(t *testing.T) {
	url := fakeSTUNObserver(t)

	// 借一个空闲端口当「媒体端口」。
	probe, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatalf("申请端口失败: %v", err)
	}
	mediaPort := probe.LocalAddr().(*net.UDPAddr).Port
	_ = probe.Close()

	endpoint, err := ProbeEndpoint(context.Background(), []string{url}, mediaPort, time.Second)
	if err != nil {
		t.Fatalf("探测失败: %v", err)
	}
	if endpoint.Port != mediaPort {
		t.Fatalf("探测到端口 %d，期望 %d", endpoint.Port, mediaPort)
	}
	if !endpoint.Addr.IsLoopback() {
		t.Fatalf("探测到地址 %s，期望回环地址", endpoint.Addr)
	}
}

// 端口被占用时必须明确报绑定错误，而不是悄悄换成临时端口——
// 换了端口就失去了「映射端口是否同号」的意义。
func TestProbeEndpointReportsBindFailure(t *testing.T) {
	busy, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatalf("申请端口失败: %v", err)
	}
	defer func() { _ = busy.Close() }()
	port := busy.LocalAddr().(*net.UDPAddr).Port

	_, err = ProbeEndpoint(context.Background(), []string{"stun:127.0.0.1:3478"}, port, 50*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "bind") {
		t.Fatalf("期望绑定失败，得到 %v", err)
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
