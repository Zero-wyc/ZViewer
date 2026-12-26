package whip

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
	"zviewer/backend/internal/piik/server/protocol"
	"zviewer/backend/internal/share/piikbridge"
)

// HostSignaler 是桥接层暴露给 WHIP 会话的最小面：签发 Piik 凭证、进程内信令入口、按房间强制 SFU
type HostSignaler interface {
	Host(roomID string) (piikbridge.Credentials, error)
	Viewer(roomID string) (piikbridge.Credentials, error)
	SiteTicket(subject string) string
	LoopbackOrigin() string
	SetRoomSfuOnly(roomID string, only bool) error
}

// publisherSession 是一次已建立的 WHIP 推流会话：OBS 的 offer 已由 Piik SFU 应答
//
// 会话生命周期内保持两条进程内信令连接：虚拟房主（承载 OBS 的发布）与引导订阅
// （一个仅用于触发并维持 publication 的隐藏观众，服务端按观众首跳决定何时创建发布）
type publisherSession struct {
	permitID   string
	roomID     string
	generation string
	answer     string

	host   *signalClient
	viewer *signalClient
	ghost  atomic.Pointer[webrtc.PeerConnection]

	cancel    context.CancelFunc
	done      chan struct{}
	stopping  atomic.Bool
	closeOnce sync.Once
	onClose   func(*publisherSession)
	logf      func(string, ...any)
}

// stop 结束会话并断开两条信令与引导订阅
func (s *publisherSession) stop() {
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		s.stopping.Store(true)
		s.cancel()
		if ghost := s.ghost.Load(); ghost != nil {
			_ = ghost.Close()
		}
		s.host.close()
		s.viewer.close()
		close(s.done)
		if s.onClose != nil {
			go s.onClose(s)
		}
	})
}

func (s *publisherSession) alive() bool {
	if s == nil {
		return false
	}
	select {
	case <-s.done:
		return false
	default:
		return true
	}
}

func newClientID() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		panic("无法生成客户端 ID")
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}

func newShareGeneration() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		panic("无法生成共享代际")
	}
	return "whip-" + base64.RawURLEncoding.EncodeToString(buf)
}

func signalError(message signalMessage) error {
	if message.Code != "" {
		return fmt.Errorf("%s: %s", message.Code, message.Message)
	}
	return errors.New(message.Message)
}

// startPublisherSession 建立虚拟房主与引导订阅，把 OBS 的 offer 交给 Piik 内嵌 SFU 发布
func startPublisherSession(sig HostSignaler, p Permit, offer string, info offerInfo, logf func(string, ...any), onClose func(*publisherSession)) (*publisherSession, error) {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	hostCred, err := sig.Host(p.RoomID)
	if err != nil {
		return nil, fmt.Errorf("获取 Piik 房主凭证失败: %w", err)
	}
	viewerCred, err := sig.Viewer(p.RoomID)
	if err != nil {
		return nil, fmt.Errorf("获取 Piik 观众凭证失败: %w", err)
	}
	if err := sig.SetRoomSfuOnly(p.RoomID, true); err != nil {
		return nil, fmt.Errorf("设置房间 SFU 路由失败: %w", err)
	}
	origin := sig.LoopbackOrigin()
	ticket := sig.SiteTicket("whip:" + p.RoomID)

	dialCtx, cancelDial := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancelDial()
	host, err := dialSignal(dialCtx, origin, ticket)
	if err != nil {
		return nil, err
	}
	viewer, err := dialSignal(dialCtx, origin, ticket)
	if err != nil {
		host.close()
		return nil, err
	}

	_, cancel := context.WithCancel(context.Background())
	s := &publisherSession{
		permitID:   p.ID,
		roomID:     p.RoomID,
		generation: generateGeneration(),
		host:       host,
		viewer:     viewer,
		cancel:     cancel,
		done:       make(chan struct{}),
		onClose:    onClose,
		logf:       logf,
	}
	fail := func(err error) (*publisherSession, error) {
		s.stop()
		return nil, err
	}

	routePolicy := map[string]any{"peerOnly": false, "topologyOptimization": true, "natPrediction": false}

	// 1. 虚拟房主认证：roomOnly 只进房，随后 start-sharing 起代际
	if err := host.send(map[string]any{
		"type": "authenticate", "protocol": protocol.SignalingProtocol,
		"roomId": hostCred.RoomID, "role": "host", "token": hostCred.Token,
		"clientId": newClientID(), "roomOnly": true, "roomSession": true,
		"routePolicy": routePolicy,
	}); err != nil {
		return fail(fmt.Errorf("发送房主认证失败: %w", err))
	}
	hostAuth, err := host.waitFor(5*time.Second, func(m signalMessage) bool {
		return m.Type == "authenticated" || m.Type == "error"
	})
	if err != nil {
		return fail(fmt.Errorf("等待房主认证失败: %w", err))
	}
	if hostAuth.Type != "authenticated" {
		return fail(fmt.Errorf("房主认证被拒绝: %w", signalError(hostAuth)))
	}

	shareGeneration := newShareGeneration()
	if err := host.send(map[string]any{
		"type": "start-sharing", "shareGeneration": shareGeneration, "routePolicy": routePolicy,
	}); err != nil {
		return fail(fmt.Errorf("发送开播请求失败: %w", err))
	}
	started, err := host.waitFor(5*time.Second, func(m signalMessage) bool {
		return m.Type == "sharing-started" || m.Type == "sharing-start-failed" || m.Type == "error"
	})
	if err != nil {
		return fail(fmt.Errorf("等待开播确认失败: %w", err))
	}
	if started.Type != "sharing-started" {
		return fail(fmt.Errorf("开播被拒绝: %w", signalError(started)))
	}

	// 2. 引导订阅认证：它的加入触发路由为房间创建 SFU publication，
	//    服务端随即向虚拟房主下发 sfu-config（发布连接信息）
	if err := viewer.send(map[string]any{
		"type": "authenticate", "protocol": protocol.SignalingProtocol,
		"roomId": viewerCred.RoomID, "role": "viewer", "viewerGrant": viewerCred.Grant,
		"clientId": newClientID(),
	}); err != nil {
		return fail(fmt.Errorf("发送观众认证失败: %w", err))
	}
	viewerAuth, err := viewer.waitFor(5*time.Second, func(m signalMessage) bool {
		return m.Type == "authenticated" || m.Type == "error"
	})
	if err != nil {
		return fail(fmt.Errorf("等待引导订阅认证失败: %w", err))
	}
	if viewerAuth.Type != "authenticated" {
		return fail(fmt.Errorf("引导订阅认证被拒绝: %w", signalError(viewerAuth)))
	}

	// 3. 等房主的 sfu-config（发布代际与连接标识）
	//
	// 上一次推流遗留的旧 sfu-config 可能在新连接认证时就已下发，连接信息不能复用：
	// 先等本次 route-update prepare 里的发布代际，再只接受代际匹配的配置
	expectedGeneration := ""
	configMsg, err := host.waitFor(8*time.Second, func(m signalMessage) bool {
		if m.Type == "error" {
			return true
		}
		if m.Type == "route-update" && m.Phase == "prepare" && m.Assignment != nil &&
			m.Assignment.SFUPublicationGeneration != nil && *m.Assignment.SFUPublicationGeneration != "" {
			expectedGeneration = *m.Assignment.SFUPublicationGeneration
			return false
		}
		if m.Type == "sfu-config" && m.ConnectionID != "" {
			if expectedGeneration == "" || m.PublicationGeneration != expectedGeneration {
				logf("[whip] 忽略过期的 SFU 发布配置：room=%s generation=%s", p.RoomID, m.PublicationGeneration)
				return false
			}
			return true
		}
		return false
	})
	if err != nil {
		return fail(fmt.Errorf("等待 SFU 发布配置失败: %w", err))
	}
	if configMsg.Type == "error" {
		return fail(fmt.Errorf("SFU 发布配置失败: %w", signalError(configMsg)))
	}
	publicationConfig := configMsg
	logf("[whip] 收到 SFU 发布配置：room=%s revision=%d generation=%s connection=%s", p.RoomID, publicationConfig.Revision, publicationConfig.PublicationGeneration, publicationConfig.ConnectionID)

	// 4. 房主把 OBS 的 offer 作为 sfu-signal 发给 SFU，等待 answer 与候选
	media := map[string]any{
		"codec": "h264",
		"layers": []map[string]any{{
			"rid": "", "width": 1920, "height": 1080, "bitrate": 4_000_000,
		}},
		"audio":        info.audio,
		"audioBitrate": 0,
	}
	if info.audio {
		media["audioBitrate"] = 64_000
	}
	if err := host.send(map[string]any{
		"type": "sfu-signal", "revision": publicationConfig.Revision,
		"publicationGeneration": publicationConfig.PublicationGeneration,
		"connectionId":          publicationConfig.ConnectionID,
		"kind":                  "description",
		"description":           map[string]any{"type": "offer", "sdp": offer},
		"media":                 media,
	}); err != nil {
		return fail(fmt.Errorf("发送发布 offer 失败: %w", err))
	}

	// 5. 收集 SFU 的 answer 与 ICE 候选，直到候选收集结束（candidate 为 null）
	var answer *signalSDP
	var candidates []candidateLine
	gatheringDone := false
	deadline := time.Now().Add(10 * time.Second)
	for answer == nil || !gatheringDone {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return fail(errors.New("等待 SFU 应答超时"))
		}
		msg, err := host.next(remaining)
		if err != nil {
			return fail(fmt.Errorf("等待 SFU 应答失败: %w", err))
		}
		switch msg.Type {
		case "error":
			return fail(fmt.Errorf("SFU 发布失败: %w", signalError(msg)))
		case "sfu-signal":
			if msg.ConnectionID != publicationConfig.ConnectionID {
				continue
			}
			switch msg.Kind {
			case "description":
				if msg.Description != nil && msg.Description.Type == "answer" {
					copied := *msg.Description
					answer = &copied
				}
			case "candidate":
				if msg.Candidate == nil {
					gatheringDone = true
				} else {
					line := candidateLine{candidate: msg.Candidate.Candidate}
					if msg.Candidate.SDPMid != nil {
						line.sdpMid = *msg.Candidate.SDPMid
					}
					if msg.Candidate.SDPMLineIndex != nil {
						line.sdpMLineIndex = *msg.Candidate.SDPMLineIndex
					}
					candidates = append(candidates, line)
				}
			}
		}
	}

	s.answer = mergeCandidates(answer.SDP, candidates)
	logf("[whip] SFU 已应答：room=%s permit=%s generation=%s audio=%v", p.RoomID, p.ID, s.generation, info.audio)

	// 6. 引导订阅放到后台完成：Piik 的订阅 offer 要等发布者媒体首包就绪才生成，
	//    而 OBS 要等本次响应里的 answer 才会建连推流，在这里同步等待会互相锁死
	go s.bootstrap(20 * time.Second)
	return s, nil
}

// bootstrap 以隐藏观众身份完成一条 SFU 订阅并上报就绪
//
// 没有这条订阅，Piik 路由会停在 prepare、publication 无法提交为活跃，观众也拿不到转发。
// 它依赖 OBS 拿到 answer 后开始推流，因此只能在 HTTP 响应返回之后进行。
func (s *publisherSession) bootstrap(timeout time.Duration) {
	ghost, err := runBootstrapViewer(s.viewer, timeout)
	if err != nil {
		if !s.stopping.Load() {
			s.logf("[whip] 引导订阅失败，结束推流：room=%s permit=%s err=%v", s.roomID, s.permitID, err)
		}
		s.stop()
		return
	}
	s.ghost.Store(ghost)
	if !s.alive() {
		_ = ghost.Close()
		return
	}
	s.logf("[whip] 推流会话已就绪：room=%s permit=%s generation=%s", s.roomID, s.permitID, s.generation)
	// 会话就绪后持续消费两条连接，任一断开都视为推流异常结束
	go s.monitor()
}

func (s *publisherSession) monitor() {
	hostErr := make(chan error, 1)
	viewerErr := make(chan error, 1)
	go func() {
		for {
			msg, err := s.host.next(500 * time.Millisecond)
			if err != nil {
				if isTimeout(err) {
					select {
					case <-s.done:
						return
					default:
						continue
					}
				}
				hostErr <- err
				return
			}
			if msg.Type == "error" || msg.Type == "room-closed" {
				hostErr <- signalError(msg)
				return
			}
		}
	}()
	go func() {
		for {
			msg, err := s.viewer.next(500 * time.Millisecond)
			if err != nil {
				if isTimeout(err) {
					select {
					case <-s.done:
						return
					default:
						continue
					}
				}
				viewerErr <- err
				return
			}
			if msg.Type == "sfu-signal" && msg.Kind == "candidate" && msg.Candidate != nil {
				if ghost := s.ghost.Load(); ghost != nil {
					applyCandidate(ghost, *msg.Candidate)
				}
			}
			if msg.Type == "error" || msg.Type == "room-closed" {
				viewerErr <- signalError(msg)
				return
			}
		}
	}()
	select {
	case <-s.done:
	case err := <-hostErr:
		if err != nil && !s.stopping.Load() {
			s.logf("[whip] 房主信令中断，结束推流：%v", err)
		}
		s.stop()
	case err := <-viewerErr:
		if err != nil && !s.stopping.Load() {
			s.logf("[whip] 引导订阅中断，结束推流：%v", err)
		}
		s.stop()
	}
}

func isTimeout(err error) bool {
	return err != nil && err.Error() == "等待信令消息超时"
}

func applyCandidate(pc *webrtc.PeerConnection, candidate signalCandidate) {
	index := uint16(0)
	if candidate.SDPMLineIndex != nil && *candidate.SDPMLineIndex >= 0 {
		index = uint16(*candidate.SDPMLineIndex)
	}
	init := webrtc.ICECandidateInit{
		Candidate:     candidate.Candidate,
		SDPMid:        candidate.SDPMid,
		SDPMLineIndex: &index,
	}
	if candidate.UsernameFragment != nil {
		init.UsernameFragment = candidate.UsernameFragment
	}
	_ = pc.AddICECandidate(init)
}

// runBootstrapViewer 以隐藏观众身份完成一条 SFU 订阅：应答 offer、连上 SFU 并上报 route-ready
//
// 服务端在观众首跳时创建并维护 publication，没有这个订阅，OBS 的 WHIP POST 将一直等不到 sfu-config
func runBootstrapViewer(viewer *signalClient, timeout time.Duration) (*webrtc.PeerConnection, error) {
	configMsg, err := viewer.waitFor(timeout, func(m signalMessage) bool {
		return (m.Type == "sfu-config" && m.ConnectionID != "") || m.Type == "error"
	})
	if err != nil {
		return nil, fmt.Errorf("等待订阅配置失败: %w", err)
	}
	if configMsg.Type == "error" {
		return nil, signalError(configMsg)
	}

	// 等服务的订阅 offer；期间到达的候选先收集
	var offer *signalSDP
	var pending []candidateLine
	deadline := time.Now().Add(timeout)
	for offer == nil {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return nil, errors.New("等待订阅 offer 超时")
		}
		msg, err := viewer.next(remaining)
		if err != nil {
			return nil, fmt.Errorf("等待订阅 offer 失败: %w", err)
		}
		if msg.Type == "error" {
			return nil, signalError(msg)
		}
		if msg.Type != "sfu-signal" || msg.ConnectionID != configMsg.ConnectionID {
			continue
		}
		switch msg.Kind {
		case "description":
			if msg.Description != nil && msg.Description.Type == "offer" {
				copied := *msg.Description
				offer = &copied
			}
		case "candidate":
			if msg.Candidate != nil {
				line := candidateLine{candidate: msg.Candidate.Candidate}
				if msg.Candidate.SDPMid != nil {
					line.sdpMid = *msg.Candidate.SDPMid
				}
				if msg.Candidate.SDPMLineIndex != nil {
					line.sdpMLineIndex = *msg.Candidate.SDPMLineIndex
				}
				pending = append(pending, line)
			}
		}
	}

	se := webrtc.SettingEngine{}
	// 引导订阅与服务端同机，回环候选保证容器/单网卡环境也能连上
	se.SetIncludeLoopbackCandidate(true)
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, fmt.Errorf("创建订阅连接失败: %w", err)
	}
	cleanup := func(err error) (*webrtc.PeerConnection, error) {
		_ = pc.Close()
		return nil, err
	}

	connected := make(chan struct{})
	var connectedOnce sync.Once
	failed := make(chan error, 1)
	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		if state == webrtc.ICEConnectionStateFailed {
			select {
			case failed <- errors.New("引导订阅 ICE 连接失败"):
			default:
			}
		}
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			connectedOnce.Do(func() { close(connected) })
		}
		if state == webrtc.PeerConnectionStateFailed {
			select {
			case failed <- errors.New("引导订阅连接失败"):
			default:
			}
		}
	})
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		// 引导订阅只需要连接与解码通路成立，收下的包直接丢弃，避免缓冲堆积
		go func() {
			for {
				if _, _, err := track.ReadRTP(); err != nil {
					return
				}
			}
		}()
	})
	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		if candidate == nil {
			return
		}
		init := candidate.ToJSON()
		payload := map[string]any{
			"type": "sfu-signal", "revision": configMsg.Revision,
			"publicationGeneration": configMsg.PublicationGeneration,
			"connectionId":          configMsg.ConnectionID,
			"kind":                  "candidate",
		}
		encoded, err := json.Marshal(init)
		if err != nil {
			return
		}
		var decoded map[string]any
		if json.Unmarshal(encoded, &decoded) != nil {
			return
		}
		payload["candidate"] = decoded
		_ = viewer.send(payload)
	})

	if err := pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer, SDP: offer.SDP,
	}); err != nil {
		return cleanup(fmt.Errorf("设置订阅 offer 失败: %w", err))
	}
	for _, line := range pending {
		index := uint16(line.sdpMLineIndex)
		mid := line.sdpMid
		init := webrtc.ICECandidateInit{Candidate: line.candidate, SDPMid: &mid, SDPMLineIndex: &index}
		_ = pc.AddICECandidate(init)
	}
	// 与前端观众一致：对 Opus 声明立体声与高码率上限，避免被服务端按音频能力拒绝
	for _, transceiver := range pc.GetTransceivers() {
		if transceiver.Kind() != webrtc.RTPCodecTypeAudio {
			continue
		}
		for _, codec := range transceiver.Receiver().GetParameters().Codecs {
			if codec.MimeType == webrtc.MimeTypeOpus {
				codec.SDPFmtpLine = "stereo=1;maxaveragebitrate=510000"
				_ = transceiver.SetCodecPreferences([]webrtc.RTPCodecParameters{codec})
				break
			}
		}
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return cleanup(fmt.Errorf("创建订阅 answer 失败: %w", err))
	}
	if err := pc.SetLocalDescription(answer); err != nil {
		return cleanup(fmt.Errorf("设置订阅 answer 失败: %w", err))
	}
	if err := viewer.send(map[string]any{
		"type": "sfu-signal", "revision": configMsg.Revision,
		"publicationGeneration": configMsg.PublicationGeneration,
		"connectionId":          configMsg.ConnectionID,
		"kind":                  "description",
		"description":           map[string]any{"type": "answer", "sdp": answer.SDP},
	}); err != nil {
		return cleanup(fmt.Errorf("发送订阅 answer 失败: %w", err))
	}

	// 等连接建立，期间继续应用服务端候选
	waitDeadline := time.Now().Add(timeout)
	for {
		select {
		case <-connected:
			goto ready
		case err := <-failed:
			return cleanup(err)
		default:
		}
		if time.Now().After(waitDeadline) {
			return cleanup(errors.New("等待订阅连接建立超时"))
		}
		msg, err := viewer.next(500 * time.Millisecond)
		if err != nil {
			if isTimeout(err) {
				continue
			}
			return cleanup(fmt.Errorf("订阅信令中断: %w", err))
		}
		if msg.Type == "error" {
			return cleanup(signalError(msg))
		}
		if msg.Type == "sfu-signal" && msg.Kind == "candidate" && msg.Candidate != nil {
			applyCandidate(pc, *msg.Candidate)
		}
	}

ready:
	// 与前端观众订阅端一致：连接建立后先上报传输就绪，再上报路由就绪
	if err := viewer.send(map[string]any{
		"type": "route-transport-connected", "revision": configMsg.Revision,
		"connectionId": configMsg.ConnectionID,
	}); err != nil {
		return cleanup(fmt.Errorf("发送 route-transport-connected 失败: %w", err))
	}
	if err := viewer.send(map[string]any{
		"type": "route-ready", "revision": configMsg.Revision, "phase": "prepare",
	}); err != nil {
		return cleanup(fmt.Errorf("发送 route-ready 失败: %w", err))
	}
	return pc, nil
}
