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
