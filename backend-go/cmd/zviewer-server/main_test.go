package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"zviewer/backend/internal/config"
	"zviewer/backend/internal/share/sfu"
)

// 监听地址拼接。HOST="::" 是 start-prod.ps1 显式设置的（要双栈），
// 直接 fmt.Sprintf("%s:%d") 会拼出 ":::3333" 让 Listen 失败——服务压根起不来。
func TestListenAddr(t *testing.T) {
	cases := []struct {
		host string
		want string
	}{
		{"", ":3333"},                   // 不指定 host：双栈通配
		{"::", "[::]:3333"},             // IPv6 通配必须加方括号
		{"::1", "[::1]:3333"},           // IPv6 回环
		{"127.0.0.1", "127.0.0.1:3333"}, // IPv4 原样
		{"localhost", "localhost:3333"}, // 主机名原样
	}
	for _, c := range cases {
		cfg := &config.Config{Port: 3333, Host: c.host}
		if got := listenAddr(cfg); got != c.want {
			t.Errorf("listenAddr(host=%q) = %q, want %q", c.host, got, c.want)
		}
	}
}

// 公网 IP 变化后，复查循环必须把新地址写进引擎：只探一次的实现在家宽
// 重新拨号后会一直下发旧候选，表现为「本来能看，过一会儿又黑屏」。
func TestRefreshMediaAddressUpdatesEngine(t *testing.T) {
	engine, err := sfu.NewEngine(sfu.EngineOptions{Port: 0, DisableTCP: true})
	if err != nil {
		t.Fatalf("建引擎失败: %v", err)
	}
	defer func() { _ = engine.Close() }()

	if engine.PublicIP() != "" {
		t.Fatalf("没配置公网地址时不该有初始值: %q", engine.PublicIP())
	}

	original := discoverMediaPublicIP
	discoverMediaPublicIP = func(context.Context) (netip.Addr, error) {
		return netip.MustParseAddr("203.0.113.7"), nil
	}
	defer func() { discoverMediaPublicIP = original }()

	cfg := &config.Config{
		MediaRefreshInterval: 20 * time.Millisecond,
		ShareMediaPort:       engine.Port(),
	}
	stop := make(chan struct{})
	defer close(stop)
	go refreshMediaAddress(stop, cfg, engine, nil, false, nil)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if engine.PublicIP() == "203.0.113.7" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("复查循环没有更新公网地址，当前 %q", engine.PublicIP())
}

// 显式配置公网地址时不该被自动探测覆盖：地址由运维保证（云主机弹性 IP、
// FRP 固定入口），进程自己改掉会让所有候选指向一个意外的地方。
func TestRefreshMediaAddressSkipsExplicitConfig(t *testing.T) {
	engine, err := sfu.NewEngine(sfu.EngineOptions{
		Port: 0, DisableTCP: true, PublicIP: "198.51.100.9",
	})
	if err != nil {
		t.Fatalf("建引擎失败: %v", err)
	}
	defer func() { _ = engine.Close() }()

	original := discoverMediaPublicIP
	called := make(chan struct{}, 1)
	discoverMediaPublicIP = func(context.Context) (netip.Addr, error) {
		select {
		case called <- struct{}{}:
		default:
		}
		return netip.MustParseAddr("203.0.113.7"), nil
	}
	defer func() { discoverMediaPublicIP = original }()

	cfg := &config.Config{
		MediaRefreshInterval: 20 * time.Millisecond,
		ShareMediaPublicIP:   "198.51.100.9",
		ShareMediaPort:       engine.Port(),
	}
	stop := make(chan struct{})
	defer close(stop)
	go refreshMediaAddress(stop, cfg, engine, nil, true, nil)

	select {
	case <-called:
		t.Fatal("显式配置了公网地址，不该再自动探测")
	case <-time.After(150 * time.Millisecond):
	}
	if engine.PublicIP() != "198.51.100.9" {
		t.Fatalf("显式地址被覆盖: %q", engine.PublicIP())
	}
}

// 多出口 NAT 的地址池会让每次探测返回不同 IP。这种情况必须一直停留在
// 「确认中」，不能把候选来回改：抖动的候选比旧地址更难连上。
func TestRefreshMediaAddressIgnoresFlappingAddress(t *testing.T) {
	engine, err := sfu.NewEngine(sfu.EngineOptions{Port: 0, DisableTCP: true})
	if err != nil {
		t.Fatalf("建引擎失败: %v", err)
	}
	defer func() { _ = engine.Close() }()

	original := discoverMediaPublicIP
	var calls atomic.Int32
	discoverMediaPublicIP = func(context.Context) (netip.Addr, error) {
		return netip.MustParseAddr(fmt.Sprintf("203.0.113.%d", calls.Add(1)%200+1)), nil
	}
	defer func() { discoverMediaPublicIP = original }()

	cfg := &config.Config{
		MediaRefreshInterval: 15 * time.Millisecond,
		ShareMediaPort:       engine.Port(),
	}
	stop := make(chan struct{})
	defer close(stop)
	go refreshMediaAddress(stop, cfg, engine, nil, false, nil)

	time.Sleep(200 * time.Millisecond)
	if calls.Load() < 3 {
		t.Fatalf("复查没有跑够轮次（%d）", calls.Load())
	}
	if engine.PublicIP() != "" {
		t.Fatalf("地址一直在变时不该切换，当前 %q", engine.PublicIP())
	}
}

// 显式把私有地址写进 SHARE_MEDIA_PUBLIC_IP 是最隐蔽的一种误配：日志若是
// 平铺直叙地写「对外地址=192.168.1.10」，看上去像配置成功，实际公网观众
// 一直黑屏。这条用例锁住「启动期必须以 ERROR 级别点名后果」。
func TestExplicitPrivatePublicIPIsReportedAsError(t *testing.T) {
	var buf bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(previous)

	cfg := &config.Config{ShareMediaPublicIP: "192.168.1.10", ShareMediaPort: 3333}
	got, fromConfig := resolveMediaPublicIPOrEmpty(cfg)
	if got != "192.168.1.10" || !fromConfig {
		t.Fatalf("显式配置应原样采用（局域网部署是合法形态），得到 %q / %v", got, fromConfig)
	}
	output := buf.String()
	if !strings.Contains(output, "[error]") || !strings.Contains(output, "不是公网地址") {
		t.Fatalf("私有地址应在启动日志里报错，实际：%s", output)
	}
}

// 公网地址正常路径不该出现 ERROR：把告警加宽成「所有显式配置都报错」
// 会让每一台云主机都顶着一条假故障。
func TestExplicitPublicIPIsAccepted(t *testing.T) {
	var buf bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(previous)

	cfg := &config.Config{ShareMediaPublicIP: "203.0.113.9", ShareMediaPort: 3333}
	got, fromConfig := resolveMediaPublicIPOrEmpty(cfg)
	if got != "203.0.113.9" || !fromConfig {
		t.Fatalf("公网地址应被采用，得到 %q / %v", got, fromConfig)
	}
	if strings.Contains(buf.String(), "[error]") {
		t.Fatalf("公网地址不该报错：%s", buf.String())
	}
}

// only 模式没有直连兜底：没有对外地址时必须在开播前报错，否则现场表现
// 就是「中继也切了，但一直黑」，还要运维从 ICE 日志里倒推。
func TestRelayOnlyWithoutPublicAddressIsReported(t *testing.T) {
	var buf bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(previous)

	warnIfRelayOnlyWithoutPublicAddress(&config.Config{ShareSfuMode: "only"}, "")
	if !strings.Contains(buf.String(), "[error]") || !strings.Contains(buf.String(), "ICE checking") {
		t.Fatalf("only + 无对外地址应报错并说明现象，实际：%s", buf.String())
	}

	// 有地址、或不是 only 模式，都不该出现这条 error。
	buf.Reset()
	warnIfRelayOnlyWithoutPublicAddress(&config.Config{ShareSfuMode: "only"}, "203.0.113.9")
	warnIfRelayOnlyWithoutPublicAddress(&config.Config{ShareSfuMode: "fallback"}, "")
	if buf.Len() != 0 {
		t.Fatalf("不该报错的场景产生了日志：%s", buf.String())
	}
}
