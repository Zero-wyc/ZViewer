package sfu

import (
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestMediaAddressRewriteRules(t *testing.T) {
	rules, err := mediaAddressRewriteRules("203.0.113.7")
	if err != nil {
		t.Fatalf("合法 IP 不该报错: %v", err)
	}
	if len(rules) != 1 {
		t.Fatalf("规则条数 = %d，期望 1", len(rules))
	}
	rule := rules[0]
	if len(rule.External) != 1 || rule.External[0] != "203.0.113.7" {
		t.Fatalf("External = %v", rule.External)
	}
	// Append 是这里的关键：替换掉本地候选会让同网段与本机客户端失去可用的路。
	if rule.Mode != webrtc.ICEAddressRewriteAppend {
		t.Fatalf("Mode = %v，期望 Append", rule.Mode)
	}
	if rule.AsCandidateType != webrtc.ICECandidateTypeHost {
		t.Fatalf("AsCandidateType = %v，期望 Host", rule.AsCandidateType)
	}
}

// 域名不能直接交给 pion：它只认 IP 字面量，报错会拖到建 PeerConnection 时。
func TestMediaAddressRewriteRulesRejectsHostname(t *testing.T) {
	for _, value := range []string{"zviewer.example.com", "", "2001:db8::1"} {
		if _, err := mediaAddressRewriteRules(value); err == nil {
			t.Errorf("%q 应被拒绝", value)
		}
	}
}

// 起真引擎收集一次候选：公网地址必须作为**额外**候选出现，本地候选不能丢。
func TestNewEngineAppendsPublicCandidate(t *testing.T) {
	for _, disableTCP := range []bool{true, false} {
		name := "仅UDP"
		if !disableTCP {
			name = "UDP+TCP"
		}
		t.Run(name, func(t *testing.T) {
			engine, err := NewEngine(EngineOptions{Port: 0, DisableTCP: disableTCP, PublicIP: "203.0.113.7"})
			if err != nil {
				t.Fatalf("建引擎失败: %v", err)
			}
			defer func() { _ = engine.Close() }()

			if engine.PublicIP() != "203.0.113.7" {
				t.Fatalf("PublicIP = %q", engine.PublicIP())
			}
			if !strings.Contains(engine.Describe(), "203.0.113.7") {
				t.Fatalf("启动日志没有体现对外地址: %s", engine.Describe())
			}

			collected := gatherCandidates(t, engine)
			if len(collected) == 0 {
				t.Skip("本机没有任何可用网卡，跳过候选断言")
			}
			var publicUDP, publicTCP, local bool
			for _, candidate := range collected {
				if strings.Contains(candidate, "203.0.113.7") {
					if strings.Contains(candidate, " udp ") {
						publicUDP = true
					}
					if strings.Contains(candidate, " tcp ") {
						publicTCP = true
					}
					continue
				}
				if strings.Contains(candidate, " typ host") {
					local = true
				}
			}
			if !publicUDP {
				t.Fatalf("候选里没有公网 UDP 地址: %v", collected)
			}
			if !disableTCP && !publicTCP {
				t.Fatalf("候选里没有公网 TCP 地址: %v", collected)
			}
			if !local {
				t.Fatalf("本地候选被公网地址顶掉了: %v", collected)
			}
		})
	}
}

// 端口转换（路由器 / Docker / FRP 把外部 53333 转到本机随机端口）时，
// 公网候选里必须有**带外部端口**的那一条；写成本机端口，对端就是在打一个
// 公网上没人听的端口——这正是「局域网能看、5G 黑屏」的成因。
func TestNewEngineAdvertisesPublicPort(t *testing.T) {
	engine, err := NewEngine(EngineOptions{
		Port:          0,
		PublicIP:      "203.0.113.7",
		PublicPort:    53333,
		PublicTCPPort: 53337,
	})
	if err != nil {
		t.Fatalf("建引擎失败: %v", err)
	}
	defer func() { _ = engine.Close() }()

	collected := gatherCandidates(t, engine)
	if len(collected) == 0 {
		t.Skip("本机没有任何可用网卡，跳过候选断言")
	}

	var publicUDP, publicTCP, localUDP bool
	for _, candidate := range collected {
		if !strings.Contains(candidate, "203.0.113.7") {
			if strings.Contains(candidate, " typ host") && strings.Contains(candidate, " udp ") {
				localUDP = true
			}
			continue
		}
		switch {
		case strings.Contains(candidate, " udp "):
			if strings.Contains(candidate, " 53333 ") {
				publicUDP = true
			}
		case strings.Contains(candidate, " tcp "):
			if strings.Contains(candidate, " 53337 ") {
				publicTCP = true
			}
		}
	}
	if !publicUDP {
		t.Fatalf("候选里没有带外部端口 53333 的公网 UDP 地址: %v", collected)
	}

	if !publicTCP {
		t.Fatalf("候选里没有带外部端口 53337 的公网 TCP 地址: %v", collected)
	}
	// 局域网候选不能被端口映射顶掉：同一网段的观众只能靠它，很多路由器
	// 不支持公网 IP 回环（hairpin）。
	if !localUDP {
		t.Fatalf("本地 UDP 候选丢了: %v", collected)
	}
}

// 公网地址变化（家宽重新拨号）后，新连接必须拿到新候选：只在启动时探一次
// 的实现，会让候选一直指向旧 IP，表现为「本来能看，过一会儿又黑屏」。
func TestUpdatePublicEndpointRefreshesCandidates(t *testing.T) {
	engine, err := NewEngine(EngineOptions{Port: 0, DisableTCP: true})
	if err != nil {
		t.Fatalf("建引擎失败: %v", err)
	}
	defer func() { _ = engine.Close() }()

	before := gatherCandidates(t, engine)
	if len(before) == 0 {
		t.Skip("本机没有任何可用网卡，跳过候选断言")
	}
	for _, candidate := range before {
		if strings.Contains(candidate, "203.0.113.7") {
			t.Fatalf("未设置公网地址时不该出现公网候选: %v", before)
		}
	}

	if err := engine.UpdatePublicEndpoint("203.0.113.7", 53333, 0); err != nil {
		t.Fatalf("更新公网地址失败: %v", err)
	}

	after := gatherCandidates(t, engine)
	var publicUDP bool
	for _, candidate := range after {
		if strings.Contains(candidate, "203.0.113.7") && strings.Contains(candidate, " udp ") &&
			strings.Contains(candidate, " 53333 ") {
			publicUDP = true
		}
	}
	if !publicUDP {
		t.Fatalf("更新后没有出现带外部端口的公网 UDP 候选: %v", after)
	}
}

// mDNS 候选（`<uuid>.local`）只有浏览器能解析，CLI / APP / 屏蔽 mDNS 的企业
// 网络全都连不上；媒体端口本来就要暴露，藏主机名没有收益。
func TestCandidatesDisableMDNS(t *testing.T) {
	engine, err := NewEngine(EngineOptions{Port: 0, DisableTCP: true})
	if err != nil {
		t.Fatalf("建引擎失败: %v", err)
	}
	defer func() { _ = engine.Close() }()

	collected := gatherCandidates(t, engine)
	if len(collected) == 0 {
		t.Skip("本机没有任何可用网卡，跳过候选断言")
	}
	for _, candidate := range collected {
		if strings.Contains(candidate, ".local") {
			t.Fatalf("候选里仍有 mDNS 主机名: %s", candidate)
		}
	}
}

// gatherCandidates 用引擎的 SettingEngine 收一轮候选，等收集结束再返回。
func gatherCandidates(t *testing.T, engine *Engine) []string {
	t.Helper()
	api := webrtc.NewAPI(webrtc.WithSettingEngine(engine.Settings()))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("建 PeerConnection 失败: %v", err)
	}
	defer func() { _ = pc.Close() }()

	gathered := make(chan []string, 1)
	var candidates []string
	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		if candidate == nil {
			select {
			case gathered <- candidates:
			default:
			}
			return
		}
		candidates = append(candidates, candidate.ToJSON().Candidate)
	})
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatalf("createOffer 失败: %v", err)
	}
	// 候选在 setLocalDescription 之后才开始收集。
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatalf("setLocalDescription 失败: %v", err)
	}

	select {
	case collected := <-gathered:
		return collected
	case <-time.After(5 * time.Second):
		t.Fatal("候选收集没有结束")
		return nil
	}
}
