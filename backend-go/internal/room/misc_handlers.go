package room

import (
	"encoding/json"
	"net"
	"net/url"
	"strings"

	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/whip"
)

// 本地 CLI 代理、播放预览源与投屏子模式切换，都是挂在房间上的零散能力
// 每个事件只有十几行，单独建文件反而是噪声，所以收在一处

// cliAgentsRoom 是 CLI 代理的聚合房间（只用于列表查询，不涉及用户房间）
const cliAgentsRoom = "__cli-agents__"

// cliAgentInfo 是下发到前端 cliAgentStore 的代理信息
// agent / version / user 用指针 + omitempty：无值时整个键不出现，前端按 agent.user === myName 过滤
type cliAgentInfo struct {
	SocketID string  `json:"socketId"`
	ProxyURL string  `json:"proxyUrl"`
	Agent    *string `json:"agent,omitempty"`
	Version  *string `json:"version,omitempty"`
	User     *string `json:"user,omitempty"`
	// ResolveSource 是解析来源："host"（房主直链，默认）或 "local"（本地 Cookie）
	// 旧版 CLI 不上报此字段，前端按 local 处理，避免画质静默降级成房主账号的档位
	ResolveSource *string `json:"resolveSource,omitempty"`
}

// AttachCliAgent 只给 CLI 代理连接挂载它需要的事件。
//
// CLI 走独立握手通道，不建用户会话、不能进房；把能力在连接建立时按种类收窄，
// 比在每个房间事件里重复判断 isCliAgent 更可靠，也不会破坏现有 CLI 协议。
func (s *Service) AttachCliAgent(sc *sio.Socket) {
	if !SocketPrincipal(sc).IsCLI() {
		return
	}
	sc.On("cli-register", func(args []json.RawMessage, ack func(...any)) {
		s.handleCliRegister(sc, args)
	})
	sc.On("cli-list-agents", func(args []json.RawMessage, ack func(...any)) {
		s.handleCliListAgents(sc, args)
	})
	// CLI 代理断开时全局广播下线，必须挂在断线回调里
	// 此时连接已被服务端索引移除，只能走 socket 自己的 GetData，不走 Hub.SocketData
	sc.OnDisconnect(func(_ string) {
		v, ok := sc.GetData("cliAgent")
		if !ok {
			return
		}
		info, ok := v.(cliAgentInfo)
		if !ok {
			return
		}
		s.Hub.EmitGlobal("cli-agent-unavailable", map[string]any{"socketId": info.SocketID})
		s.Logger.Printf("[CLI] 代理下线: socketId=%s", info.SocketID)
	})
}

// bindMisc 注册预览源、子模式切换与推流可用性查询
func (s *Service) bindMisc(sc *sio.Socket) {
	sc.On("play-preview-source", func(args []json.RawMessage, ack func(...any)) {
		s.handlePlayPreviewSource(sc, args, ack)
	})
	sc.On("update-share-method", func(args []json.RawMessage, ack func(...any)) {
		s.handleUpdateShareMethod(sc, args, ack)
	})
	sc.On("query-stream-push-availability", func(_ []json.RawMessage, ack func(...any)) {
		ackOK(ack, map[string]any{"available": s.NMS.Available()})
	})
}

// normalizeLocalCliProxyURL 把 CLI 上报的 proxyUrl 归一化成 127.0.0.1
// 本地代理始终跑在当前机器上，浏览器应直接请求 127.0.0.1；只改 hostname，保留端口与路径
func normalizeLocalCliProxyURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	if port := u.Port(); port != "" {
		u.Host = net.JoinHostPort("127.0.0.1", port)
	} else {
		u.Host = "127.0.0.1"
	}
	return u.String()
}

// handleCliRegister 处理 CLI 代理注册（全局注册，不绑定房间）
// 这条事件没有 ack，失败信息走 cli-error 事件
func (s *Service) handleCliRegister(sc *sio.Socket, args []json.RawMessage) {
	if !SocketPrincipal(sc).IsCLI() {
		s.Hub.EmitTo(sc.ID, "cli-error", map[string]any{"message": "未授权的 CLI 代理连接"})
		return
	}

	raw := firstObject(args)
	proxyURL, ok := jsonStringField(raw, "proxyUrl")
	if !ok || proxyURL == "" {
		s.Hub.EmitTo(sc.ID, "cli-error", map[string]any{"message": "缺少 proxyUrl"})
		return
	}

	normalized := normalizeLocalCliProxyURL(proxyURL)

	info := cliAgentInfo{SocketID: sc.ID, ProxyURL: normalized}
	if v, ok := jsonStringField(raw, "agent"); ok {
		info.Agent = &v
	}
	if v, ok := jsonStringField(raw, "version"); ok {
		info.Version = &v
	}
	if v, ok := jsonStringField(raw, "user"); ok {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			info.User = &trimmed
		}
	}
	// 解析来源只接受 host / local，其它值与缺失一律不下发，前端按 local 处理
	if v, ok := jsonStringField(raw, "resolveSource"); ok {
		switch strings.TrimSpace(v) {
		case "host", "local":
			trimmed := strings.TrimSpace(v)
			info.ResolveSource = &trimmed
		}
	}
	sc.SetData("cliAgent", info)

	// 加入聚合房间，供 cli-list-agents 遍历
	sc.Join(cliAgentsRoom)

	s.Hub.EmitTo(sc.ID, "cli-registered", map[string]any{})
	// 注册完成后立刻补一份 EasyTier 提示：CLI 可能是在服务端组网就绪之后
	// 才连上的，只能靠这次主动下发知道可以走虚拟局域网直连。
	s.emitEasytierHint(sc.ID)
	// 全局广播，各房间前端按用户名过滤
	s.Hub.EmitGlobal("cli-agent-available", info)

	s.Logger.Printf("[CLI] 代理注册: socketId=%s user=%s source=%s proxyUrl=%s",
		sc.ID, derefString(info.User), derefString(info.ResolveSource), normalized)
}

// emitEasytierHint 向单个 CLI 连接推送当前 EasyTier 提示。
// 就绪时发完整入网参数（含网络密钥），否则明确发 ready=false 清掉旧提示。
func (s *Service) emitEasytierHint(socketID string) {
	if s.Hub == nil || socketID == "" {
		return
	}
	hint, ok := s.Easytier.Snapshot()
	if !ok {
		s.Hub.EmitTo(socketID, "easytier-hint", map[string]any{"ready": false})
		return
	}
	s.Hub.EmitTo(socketID, "easytier-hint", hint)
}

// PublishEasytierHint 在桌面端上报状态变化后广播给所有已注册 CLI。
func (s *Service) PublishEasytierHint() {
	if s.Hub == nil || s.Easytier == nil {
		return
	}
	for _, id := range s.Hub.SocketIDs(cliAgentsRoom) {
		s.emitEasytierHint(id)
	}
}

// handleCliListAgents 返回服务器上所有已注册的 CLI 代理
// 只有参数本身是字符串时才回显成 roomId（旧前端传的是裸字符串），传对象时 payload 里没有这个键
func (s *Service) handleCliListAgents(sc *sio.Socket, args []json.RawMessage) {
	agents := make([]cliAgentInfo, 0, 4)
	for _, id := range s.Hub.SocketIDs(cliAgentsRoom) {
		data := s.Hub.SocketData(id)
		if data == nil {
			continue
		}
		switch v := data["cliAgent"].(type) {
		case cliAgentInfo:
			agents = append(agents, v)
		case *cliAgentInfo:
			if v != nil {
				agents = append(agents, *v)
			}
		}
	}

	payload := map[string]any{"agents": agents}
	if len(args) > 0 && !isJSONNull(args[0]) {
		var roomID string
		if err := json.Unmarshal(args[0], &roomID); err == nil && roomID != "" {
			payload["roomId"] = roomID
		}
	}
	s.Hub.EmitTo(sc.ID, "cli-agents", payload)
}

// handlePlayPreviewSource 处理房主播放预览源（不写入影片列表）
// 预览只广播播放状态并清空 currentMovieId：预览源不持久化，不清理会让观众以为列表里那部在播
func (s *Service) handlePlayPreviewSource(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	if raw == nil {
		// payload 为 null 时与缺字段同样回「处理失败」
		ackFail(ack, "处理失败")
		return
	}
	roomID, ok := jsonStringField(raw, "roomId")
	if !ok {
		ackFail(ack, "处理失败")
		return
	}

	allowed, err := s.IsRoomHostOrModerator(ctx, sc.ID, roomID)
	if err != nil {
		s.Logger.Printf("[play-preview-source] 权限判定失败: %v", err)
		ackFail(ack, "处理失败")
		return
	}
	if !allowed {
		ackFail(ack, "无权限播放影片")
		return
	}

	s.SetCurrentMovie(roomID, nil)

	payload := map[string]any{"roomId": roomID}
	if v, ok := raw["source"]; ok && !isJSONNull(v) {
		var src any
		if err := json.Unmarshal(v, &src); err == nil {
			payload["source"] = src
		}
	}
	s.Hub.EmitRoom(roomID, "preview-source", payload)
	ackOK(ack, nil)
}

// handleUpdateShareMethod 处理房主切换投屏子模式（webrtc 或 stream-push）
// 许可生成与可用性都取 internal/whip，REST 的 OBS 配置端点与这里必须给出同一个答案
func (s *Service) handleUpdateShareMethod(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	raw := firstObject(args)
	if raw == nil {
		ackFail(ack, "切换子模式失败")
		return
	}
	roomID, ok := jsonStringField(raw, "roomId")
	if !ok {
		ackFail(ack, "切换子模式失败")
		return
	}

	host, err := s.IsRoomHost(ctx, sc.ID, roomID)
	if err != nil {
		s.Logger.Printf("[update-share-method] 权限判定失败: %v", err)
		ackFail(ack, "切换子模式失败")
		return
	}
	if !host {
		ackFail(ack, "无权限：仅房主可切换子模式")
		return
	}

	room, err := s.Rooms.FindByRoomID(ctx, roomID)
	if err != nil {
		if err == store.ErrRoomNotFound {
			ackFail(ack, "房间不存在")
			return
		}
		s.Logger.Printf("[update-share-method] 读取房间失败: %v", err)
		ackFail(ack, "切换子模式失败")
		return
	}
	if room.Mode != "screen-share" {
		ackFail(ack, "仅投屏模式支持子模式切换")
		return
	}

	shareMethod, ok := jsonStringField(raw, "shareMethod")
	if !ok {
		// 缺失时数据库 CHECK 约束会拒绝写入，这里直接回同一文案
		ackFail(ack, "切换子模式失败")
		return
	}

	// 切到 stream-push 前校验 WHIP 推流是否可用，不可用时提示管理员
	if shareMethod == "stream-push" && !s.NMS.Available() {
		ackFail(ack, "推流服务不可用，请联系管理员检查共享信令配置")
		return
	}

	// 切到 stream-push 时补一个推流码，已有则复用，不覆盖 OBS 里填好的值
	var newKey *string
	if shareMethod == "stream-push" && (room.StreamKey == nil || *room.StreamKey == "") {
		k := whip.GenerateStreamKey()
		newKey = &k
	}
	if err := s.Rooms.SetShareMethod(ctx, roomID, shareMethod, newKey); err != nil {
		s.Logger.Printf("[update-share-method] 写入失败: %v", err)
		ackFail(ack, "切换子模式失败")
		return
	}

	// 切回 WebRTC 时直接断开 OBS，否则离线宽限期会让切换在短时间内一直报「推流没有停止」
	if shareMethod != "stream-push" {
		s.stopStreamPush(room)
	}

	streamKey := room.StreamKey
	if newKey != nil {
		streamKey = newKey
	}

	s.Hub.EmitRoom(roomID, "share-method-changed", map[string]any{
		"roomId":      roomID,
		"shareMethod": shareMethod,
	})
	ackOK(ack, map[string]any{
		"shareMethod": shareMethod,
		"streamKey":   streamKey,
	})
}
