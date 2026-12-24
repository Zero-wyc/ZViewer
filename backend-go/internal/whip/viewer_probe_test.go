package whip

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// TestViewerProbeReceivesMedia 是实机验证用的观众收流探测：模拟前端观众走完 Piik WebRTC 订阅链路并统计收到的 RTP。
// 默认跳过，只在已启动服务并且有房主正在 WHIP 推流时手动运行，例如：
//
//	PROBE_VIEWER=1 PROBE_URL=http://127.0.0.1:3333 PROBE_ROOM=WHIPTEST PROBE_USER=root PROBE_PASS=xxx \
//	  go test ./internal/whip/ -run TestViewerProbeReceivesMedia -v
//
// 需要该账号已进入房间并具备可用的观众会话。
func TestViewerProbeReceivesMedia(t *testing.T) {
	if os.Getenv("PROBE_VIEWER") == "" {
		t.Skip("未设置 PROBE_VIEWER，跳过观众实机探测")
	}
	base := os.Getenv("PROBE_URL")
	room := os.Getenv("PROBE_ROOM")
	user := os.Getenv("PROBE_USER")
	pass := os.Getenv("PROBE_PASS")
	postJSON := func(path, token string, body any) (map[string]any, error) {
		encoded, _ := json.Marshal(body)
		req, err := http.NewRequest(http.MethodPost, base+path, bytes.NewReader(encoded))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		var payload map[string]any
		_ = json.Unmarshal(raw, &payload)
		if resp.StatusCode != http.StatusOK {
			return payload, fmt.Errorf("HTTP %d: %s", resp.StatusCode, raw)
		}
		return payload, nil
	}

	login, err := postJSON("/api/auth/login", "", map[string]any{"username": user, "password": pass})
	if err != nil {
		t.Fatalf("登录失败: %v", err)
	}
	accessToken, _ := login["accessToken"].(string)
	session, err := postJSON("/api/share/piik/session", accessToken, map[string]any{"roomId": room})
	if err != nil {
		t.Fatalf("获取观众凭证失败: %v", err)
	}
	piikRoom, _ := session["roomId"].(string)
	grant, _ := session["viewerGrant"].(string)
	siteToken, _ := session["siteToken"].(string)
	protocol, _ := session["protocol"].(string)
	if piikRoom == "" || grant == "" || siteToken == "" {
		t.Fatalf("观众凭证不完整: %v", session)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	client, err := dialSignal(ctx, base, siteToken)
	if err != nil {
		t.Fatalf("连接信令失败: %v", err)
	}
	defer client.close()
	if err := client.send(map[string]any{
		"type": "authenticate", "protocol": protocol, "roomId": piikRoom,
		"clientId": newClientID(), "role": "viewer", "viewerGrant": grant,
	}); err != nil {
		t.Fatalf("发送认证失败: %v", err)
	}
	auth, err := client.waitFor(8*time.Second, func(m signalMessage) bool {
		return m.Type == "authenticated" || m.Type == "error"
	})
	if err != nil || auth.Type != "authenticated" {
		t.Fatalf("观众认证失败: %v %+v", err, auth)
	}
	_ = client.send(map[string]any{"type": "relay-capacity", "downstreamEdges": 3})

	var (
		cfg           *signalMessage
		pc            *webrtc.PeerConnection
		remoteApplied bool
		pending       []signalCandidate
		videoPkts     atomic.Int64
		audioPkts     atomic.Int64
		connected     = make(chan struct{})
		connectedOnce sync.Once
		subscribeOnce sync.Once
	)

	buildAnswer := func(offer signalSDP) error {
		se := webrtc.SettingEngine{}
		se.SetIncludeLoopbackCandidate(true)
		api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
		conn, err := api.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			return err
		}
		pc = conn
		conn.OnICECandidate(func(candidate *webrtc.ICECandidate) {
			if candidate == nil || cfg == nil {
				return
			}
			encoded, err := json.Marshal(candidate.ToJSON())
			if err != nil {
				return
			}
			var decoded map[string]any
			if json.Unmarshal(encoded, &decoded) != nil {
				return
			}
			_ = client.send(map[string]any{
				"type": "sfu-signal", "revision": cfg.Revision,
				"publicationGeneration": cfg.PublicationGeneration,
				"connectionId":          cfg.ConnectionID,
				"kind":                  "candidate", "candidate": decoded,
			})
		})
		conn.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
			t.Logf("观众连接状态: %s", state)
			if state == webrtc.PeerConnectionStateConnected {
				connectedOnce.Do(func() { close(connected) })
			}
		})
		conn.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
			t.Logf("收到远端轨道: kind=%s codec=%s ssrc=%d", track.Kind(), track.Codec().MimeType, track.SSRC())
			go func() {
				for {
					if _, _, err := track.ReadRTP(); err != nil {
						return
					}
					if track.Kind() == webrtc.RTPCodecTypeVideo {
						videoPkts.Add(1)
					} else {
						audioPkts.Add(1)
					}
				}
			}()
		})
		if err := conn.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
			return err
		}
		remoteApplied = true
		for _, candidate := range pending {
			applyCandidate(conn, candidate)
		}
		pending = nil
		answer, err := conn.CreateAnswer(nil)
		if err != nil {
			return err
		}
		for _, line := range strings.Split(answer.SDP, "\n") {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "m=") {
				t.Logf("  answer %s", line)
			}
		}
		if err := conn.SetLocalDescription(answer); err != nil {
			return err
		}
		return client.send(map[string]any{
			"type": "sfu-signal", "revision": cfg.Revision,
			"publicationGeneration": cfg.PublicationGeneration,
			"connectionId":          cfg.ConnectionID,
			"kind":                  "description",
			"description":           map[string]any{"type": "answer", "sdp": answer.SDP},
		})
	}

	armSubscribe := func() {
		if cfg == nil {
			return
		}
		subscribeOnce.Do(func() {
			go func() {
				time.Sleep(3 * time.Second)
				if pc == nil && cfg != nil {
					t.Logf("3 秒未收到订阅 offer，补发 subscribe")
					_ = client.send(map[string]any{
						"type": "sfu-signal", "revision": cfg.Revision,
						"publicationGeneration": cfg.PublicationGeneration,
						"connectionId":          cfg.ConnectionID, "kind": "subscribe",
					})
				}
			}()
		})
	}

	deadline := time.Now().Add(15 * time.Second)
	for {
		select {
		case <-connected:
			goto ready
		default:
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			t.Fatalf("等待观众订阅连接超时（pc=%v remoteApplied=%v cfg=%+v）", pc != nil, remoteApplied, cfg)
		}
		wait := remaining
		if wait > 200*time.Millisecond {
			wait = 200 * time.Millisecond
		}
		msg, err := client.next(wait)
		if err != nil {
			if err.Error() == "等待信令消息超时" {
				continue
			}
			t.Fatalf("等待信令失败: %v", err)
		}
		switch msg.Type {
		case "error":
			t.Fatalf("服务端返回错误: %+v", msg)
		case "sfu-config":
			if msg.ConnectionID != "" {
				copied := msg
				cfg = &copied
				t.Logf("观众收到 sfu-config: revision=%d gen=%s conn=%s", msg.Revision, msg.PublicationGeneration, msg.ConnectionID)
				armSubscribe()
			}
		case "sfu-signal":
			switch msg.Kind {
			case "description":
				if msg.Description != nil && msg.Description.Type == "offer" && pc == nil {
					copied := msg
					if cfg == nil || cfg.ConnectionID == "" {
						cfg = &copied
					}
					t.Logf("观众收到订阅 offer: conn=%s rev=%d gen=%s", msg.ConnectionID, msg.Revision, msg.PublicationGeneration)
					for _, line := range strings.Split(msg.Description.SDP, "\n") {
						line = strings.TrimSpace(line)
						if strings.HasPrefix(line, "m=") || strings.HasPrefix(line, "a=rtpmap:") || strings.HasPrefix(line, "a=fmtp:") || strings.HasPrefix(line, "a=ssrc:") {
							t.Logf("  offer %s", line)
						}
					}
					if err := buildAnswer(*msg.Description); err != nil {
						t.Fatalf("应答订阅 offer 失败: %v", err)
					}
				}
			case "candidate":
				if msg.Candidate == nil {
					continue
				}
				if pc != nil && remoteApplied {
					applyCandidate(pc, *msg.Candidate)
				} else {
					pending = append(pending, *msg.Candidate)
				}
			}
		}
	}

ready:
	if cfg == nil || pc == nil {
		t.Fatalf("连接已就绪但缺少配置或连接对象")
	}
	_ = client.send(map[string]any{
		"type": "route-transport-connected", "revision": cfg.Revision, "connectionId": cfg.ConnectionID,
	})
	_ = client.send(map[string]any{"type": "route-ready", "revision": cfg.Revision, "phase": "prepare"})
	t.Logf("观众订阅已连接，开始统计 RTP")
	observe := 4 * time.Second
	if raw := os.Getenv("PROBE_SECONDS"); raw != "" {
		if seconds, err := strconv.Atoi(raw); err == nil && seconds > 0 {
			observe = time.Duration(seconds) * time.Second
		}
	}
	// 继续消费候选并统计包
	deadline = time.Now().Add(observe)
	for time.Now().Before(deadline) {
		wait := time.Until(deadline)
		if wait > 200*time.Millisecond {
			wait = 200 * time.Millisecond
		}
		msg, err := client.next(wait)
		if err != nil {
			continue
		}
		if msg.Type == "sfu-signal" && msg.Kind == "candidate" && msg.Candidate != nil && pc != nil {
			applyCandidate(pc, *msg.Candidate)
		}
	}
	video, audio := videoPkts.Load(), audioPkts.Load()
	t.Logf("%s 内收到视频包=%d 音频包=%d", observe, video, audio)
	if video == 0 || audio == 0 {
		t.Fatalf("未收到完整媒体：video=%d audio=%d", video, audio)
	}
}
