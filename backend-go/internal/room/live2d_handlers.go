package room

import (
	"encoding/json"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"zviewer/backend/internal/sio"
)

// Live2D 悬浮层事件：声明模型、内存缓存、广播，另有 live2d-request 供新加入者补拉
//
// 指针以 15Hz 上报，state 不 ack、不落库、不逐帧广播，由 Broadcaster 每 100ms 合并成一条 patch
// 身份一律取 sc.ID，忽略 payload 里的 sid

// live2dPatchOut 是合并下行的载荷，用元组数组压缩每秒字节数
type live2dPatchOut struct {
	RoomID string   `json:"roomId"`
	Upd    [][]any  `json:"u,omitempty"`
	Rem    []string `json:"r,omitempty"`
	Add    [][]any  `json:"add,omitempty"`
	// Drag 是拖拽偏移行 [sid, dx, dy]，单开一类以免 u 行末尾的可选字段无法区分
	Drag [][]any `json:"d,omitempty"`
}

type live2dSnapshotOut struct {
	RoomID string  `json:"roomId"`
	Models [][]any `json:"models"`
	// Policy 跟快照一起下发，新进房的人一次往返拿到「谁在场」与房间规矩
	Policy live2dPolicy `json:"policy"`
}

// live2dModelRemovedOut 通知客户端正在使用的公共库模型已被删除，只带 modelId
type live2dModelRemovedOut struct {
	RoomID  string `json:"roomId"`
	ModelID string `json:"modelId"`
}

type live2dConfigPayload struct {
	RoomID  string   `json:"roomId"`
	Action  string   `json:"action"`
	Kind    string   `json:"kind"`
	ModelID string   `json:"modelId"`
	Scale   *float64 `json:"scale"`
}

// live2dActionOut 是一次瞬时动作的下行，表情用 E，动作用 G 与 I，两者互斥
// 只带下标不带名字，表情名常为空串或重名
type live2dActionOut struct {
	RoomID string `json:"roomId"`
	SID    string `json:"sid"`
	E      *int   `json:"e,omitempty"`
	G      string `json:"g,omitempty"`
	I      *int   `json:"i,omitempty"`
}

type live2dActionPayload struct {
	RoomID string `json:"roomId"`
	// E 用指针区分缺省与 0，0 是合法的第一个表情
	E *int `json:"e"`
	// G 与 I 是动作组名与组内下标，动捕开着时由本人客户端广播
	G string `json:"g"`
	I *int   `json:"i"`
}

type live2dStatePayload struct {
	RoomID string   `json:"roomId"`
	X      *float64 `json:"x"`
	Y      *float64 `json:"y"`
	AR     *float64 `json:"a"`
	// Mouth 与 Eyes 是摄像头动捕的面部姿态，只在动捕开着时出现（见 live2dStateUpdate）
	Mouth *float64 `json:"m"`
	Eyes  *float64 `json:"e"`
	// Pose 是 [嘴形, 眉毛, 滚转, 偏航, 俯仰, 视差X, 视差Y, 深度, 眼球X, 眼球Y,
	// 左眼睁开, 右眼睁开, 可用性位掩码]，0~1 编码，末位是整数位掩码
	// 前 3 项是旧协议，其余在 3D 与眼球可用时追加，与 m/e 同时出现、同时缺席
	Pose []float64 `json:"p"`
}

// live2dDragPayload 是拖拽偏移上报，数值为相对视口宽高的比例，指针区分缺字段与 0
type live2dDragPayload struct {
	RoomID string   `json:"roomId"`
	X      *float64 `json:"x"`
	Y      *float64 `json:"y"`
}

// live2dPokePayload 是戳某人的上报，只带目标 socket id，动作组由目标模型决定
type live2dPokePayload struct {
	RoomID string `json:"roomId"`
	Target string `json:"target"`
}

// live2dPokeOut 是戳一下的广播，发全房间，旁观者也要看到反应
type live2dPokeOut struct {
	RoomID string `json:"roomId"`
	From   string `json:"from"`
	Target string `json:"target"`
}

// live2dIdentity 返回用户稳定标识：登录用户用 userId，游客用 guestId，都没有时空串
//
// 游客共享 userId=0，按 userId 判定会让全房间游客互相顶替
func live2dIdentity(sc *sio.Socket) string {
	if uid := socketUserID(sc); uid != nil && *uid > 0 {
		return "u:" + strconv.FormatInt(*uid, 10)
	}
	if gid := socketGuestID(sc); gid != nil {
		return "g:" + *gid
	}
	return ""
}

// Live2DModelChecker 判断模型是否存在，由 api 层注入，room 包不碰磁盘
type Live2DModelChecker func(modelID string) bool

// SetLive2DModelChecker 注入模型库查询，api.New 里挂上
func (s *Service) SetLive2DModelChecker(fn Live2DModelChecker) { s.live2dModelExists = fn }

var (
	live2dBuiltinIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	live2dRoomIDPattern    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	// live2dMotionGroupPattern 限制动作组名字符集
	live2dMotionGroupPattern = regexp.MustCompile(`^[A-Za-z0-9_]{1,32}$`)
)

// live2dRow 把成员压成一行：[sid, name, kind, modelId, scale, ord, x, y, ar,
// mouth, eyes, dragX, dragY, form, brow, roll, headX, headY, offX, offY, depth,
// gazeX, gazeY, eyeL, eyeR, poseFlags]
//
// 末尾掩码区分「0.5 = 正对镜头」与「没开 3D」；快照 models 与 patch add 共用该形状
// 新字段只能追加在末尾，旧客户端只读前面几项
func live2dRow(m live2dMember) []any {
	return []any{
		m.SocketID, m.Name, m.Kind, m.ModelID,
		roundTo(m.Scale, 2), m.Ord,
		roundTo(m.X, 3), roundTo(m.Y, 3), roundTo(m.AR, 2),
		roundTo(m.Mouth, 2), roundTo(m.Eyes, 2),
		roundTo(m.DragX, 3), roundTo(m.DragY, 3),
		roundTo(m.Form, 2), roundTo(m.Brow, 2), roundTo(m.Roll, 2),
		roundTo(m.HeadX, 2), roundTo(m.HeadY, 2),
		roundTo(m.OffX, 2), roundTo(m.OffY, 2), roundTo(m.Depth, 2),
		roundTo(m.GazeX, 2), roundTo(m.GazeY, 2),
		roundTo(m.EyeL, 2), roundTo(m.EyeR, 2),
		m.PoseFlags,
	}
}

func live2dRows(list []live2dMember) [][]any {
	out := make([][]any, 0, len(list))
	for _, m := range list {
		out = append(out, live2dRow(m))
	}
	return out
}

// live2dStateRow 是合并下行的紧凑行：[sid, x, y, ar]，其后按需追加
//
// 行长 4 为只有视线，5 为语音张嘴，9 为整脸动捕，19 为整脸加 3D 与眼球
// 必须区分「没有面部数据」与「嘴闭眼睁」，否则客户端接管后模型不再眨眼
func live2dStateRow(m live2dMember, now time.Time) []any {
	row := []any{m.SocketID, roundTo(m.X, 3), roundTo(m.Y, 3), roundTo(m.AR, 2)}
	if !m.faceAt.IsZero() && now.Sub(m.faceAt) < live2dFaceTTL {
		row = append(row,
			roundTo(m.Mouth, 2), roundTo(m.Eyes, 2),
			roundTo(m.Form, 2), roundTo(m.Brow, 2), roundTo(m.Roll, 2),
		)
		// 3D 头部与眼球只在发送端开启时追加（PoseFlags != 0），老客户端行长不变
		if m.PoseFlags != 0 {
			row = append(row,
				roundTo(m.HeadX, 2), roundTo(m.HeadY, 2),
				roundTo(m.OffX, 2), roundTo(m.OffY, 2), roundTo(m.Depth, 2),
				roundTo(m.GazeX, 2), roundTo(m.GazeY, 2),
				roundTo(m.EyeL, 2), roundTo(m.EyeR, 2),
				m.PoseFlags,
			)
		}
		return row
	}
	if !m.voiceAt.IsZero() && now.Sub(m.voiceAt) < live2dFaceTTL {
		row = append(row, roundTo(m.VoiceMouth, 2))
	}
	return row
}

// live2dDragRow 是拖拽偏移行 [sid, dx, dy]，数值为相对视口宽高的比例
func live2dDragRow(m live2dMember) []any {
	return []any{m.SocketID, roundTo(m.DragX, 3), roundTo(m.DragY, 3)}
}

func (s *Service) bindLive2D(sc *sio.Socket) {
	sc.On("live2d-config", func(args []json.RawMessage, ack func(...any)) {
		s.handleLive2DConfig(sc, args, ack)
	})
	sc.On("live2d-state", func(args []json.RawMessage, _ func(...any)) {
		s.handleLive2DState(sc, args)
	})
	sc.On("live2d-drag", func(args []json.RawMessage, _ func(...any)) {
		s.handleLive2DDrag(sc, args)
	})
	sc.On("live2d-request", func(args []json.RawMessage, _ func(...any)) {
		s.handleLive2DRequest(sc, args)
	})
	sc.On("live2d-action", func(args []json.RawMessage, _ func(...any)) {
		s.handleLive2DAction(sc, args)
	})
	sc.On("live2d-policy-set", func(args []json.RawMessage, ack func(...any)) {
		s.handleLive2DPolicySet(sc, args, ack)
	})
	sc.On("live2d-poke", func(args []json.RawMessage, _ func(...any)) {
		s.handleLive2DPoke(sc, args)
	})
}

// handleLive2DPoke 处理戳别人的角色，无 ack，失败静默
func (s *Service) handleLive2DPoke(sc *sio.Socket, args []json.RawMessage) {
	if len(args) == 0 || len(args[0]) > 128 {
		return
	}
	var payload live2dPokePayload
	if err := json.Unmarshal(args[0], &payload); err != nil {
		return
	}
	if payload.RoomID == "" || payload.Target == "" || len(payload.Target) > 64 {
		return
	}
	// 戳自己没有意义，直接丢弃
	if payload.Target == sc.ID {
		return
	}
	// 目标没有角色时不广播
	if !s.Live2DHas(payload.RoomID, payload.Target) {
		return
	}
	// 频控与自身成员资格检查
	if !s.Live2DAllowPoke(payload.RoomID, sc.ID) {
		return
	}
	if s.Hub == nil {
		return
	}
	s.Hub.EmitRoom(payload.RoomID, "live2d-poke", live2dPokeOut{
		RoomID: payload.RoomID,
		From:   sc.ID,
		Target: payload.Target,
	})
}

// handleLive2DConfig 处理模型选择，只在换模型时发，可以查库判权限
func (s *Service) handleLive2DConfig(sc *sio.Socket, args []json.RawMessage, ack func(...any)) {
	ctx, cancel := handlerCtx()
	defer cancel()

	if len(args) == 0 || len(args[0]) > 1024 {
		ackFail(ack, "模型参数不合法")
		return
	}
	payload, ok := decodePayload[live2dConfigPayload](args)
	if !ok || payload.RoomID == "" {
		ackFail(ack, "缺少 roomId")
		return
	}
	if !s.requireInRoom(ctx, ack, sc, payload.RoomID, "不在该房间中") {
		return
	}

	if payload.Action == "clear" {
		if s.Live2DRemove(payload.RoomID, sc.ID) && s.Hub != nil {
			// 立即下发而不等 100ms ticker，模型消失要当场可见
			s.Hub.EmitRoom(payload.RoomID, "live2d-patch", live2dPatchOut{
				RoomID: payload.RoomID, Rem: []string{sc.ID},
			})
		}
		ackOK(ack, map[string]any{"models": live2dRows(s.Live2DSnapshot(payload.RoomID))})
		return
	}

	kind := payload.Kind
	if kind == "" {
		kind = "builtin"
	}
	modelID := strings.TrimSpace(payload.ModelID)

	// 外链模型只开给房主：它会让房间里每个人的浏览器去拉第三方资源
	if kind == "url" {
		if !s.requireHost(ctx, ack, sc, payload.RoomID, "只有房主可以设置自定义模型") {
			return
		}
	}
	if problem := s.validateLive2DModelRef(kind, modelID); problem != "" {
		ackFail(ack, problem)
		return
	}

	scale := 1.0
	if payload.Scale != nil {
		scale = clampFloat(*payload.Scale, live2dMinScale, live2dMaxScale)
	}

	name := "成员"
	if u := socketUsername(sc); u != nil && strings.TrimSpace(*u) != "" {
		name = strings.TrimSpace(*u)
	}
	if r := []rune(name); len(r) > 32 {
		name = string(r[:32])
	}

	member := live2dMember{
		SocketID: sc.ID,
		Identity: live2dIdentity(sc),
		Name:     name,
		Kind:     kind,
		ModelID:  modelID,
		Scale:    scale,
		X:        0.5,
		Y:        0.5,
		AR:       live2dDefaultAR,
		Eyes:     live2dDefaultEyes,
	}
	if !s.Live2DSet(payload.RoomID, member) {
		ackFail(ack, "房间内角色数量已达上限")
		return
	}

	// 回给发起者全量快照，换模型后本地名册可能已变，省一次 live2d-request
	ackOK(ack, map[string]any{"models": live2dRows(s.Live2DSnapshot(payload.RoomID))})
}

// handleLive2DState 是热路径，每客户端 15Hz，必须极轻
// 不 ack、不查库、不碰 Service.mu，只做一次 map 查表与数值钳制
func (s *Service) handleLive2DState(sc *sio.Socket, args []json.RawMessage) {
	// 上限 512：带 3D 的合法帧约 200 字节，卡 256 会被当成超长丢弃
	if len(args) == 0 || len(args[0]) > 512 {
		return
	}
	var payload live2dStatePayload
	if err := json.Unmarshal(args[0], &payload); err != nil {
		return
	}
	if payload.RoomID == "" || payload.X == nil || payload.Y == nil {
		return
	}
	// 成员资格来自上一次 live2d-config，没声明过模型的连接直接丢弃
	if !s.Live2DHas(payload.RoomID, sc.ID) {
		return
	}
	ar := live2dDefaultAR
	if payload.AR != nil {
		ar = *payload.AR
	}
	// 语音帧不能进面部通道：Mouth 会刷新 faceAt，把只张嘴变成整脸接管，说话时不再眨眼
	voiceMouth := live2dVoiceMouth(payload)
	faceMouth := payload.Mouth
	if voiceMouth != nil {
		faceMouth = nil
	}
	s.Live2DUpdateState(payload.RoomID, sc.ID, live2dStateUpdate{
		X: *payload.X, Y: *payload.Y, AR: ar,
		Mouth: faceMouth, Eyes: payload.Eyes,
		Pose: payload.Pose,
		// 是否语音帧由 payload 带了哪些字段决定，判断留在 handler
		VoiceMouth: voiceMouth,
	}, time.Now())
}

// live2dVoiceMouth 判定语音口型：只给 m，不给 e 与 p
func live2dVoiceMouth(p live2dStatePayload) *float64 {
	if p.Mouth == nil || p.Eyes != nil || len(p.Pose) >= live2dPoseBaseLen {
		return nil
	}
	return p.Mouth
}

// handleLive2DDrag 处理角色拖拽，热路径：不 ack、不查库、不碰 Service.mu，只写内存置脏
//
// 不复用 live2d-state，注视方向是连续变化的，混进来会让 u 行膨胀
func (s *Service) handleLive2DDrag(sc *sio.Socket, args []json.RawMessage) {
	if len(args) == 0 || len(args[0]) > 128 {
		return
	}
	var payload live2dDragPayload
	if err := json.Unmarshal(args[0], &payload); err != nil {
		return
	}
	if payload.RoomID == "" || payload.X == nil || payload.Y == nil {
		return
	}
	// 成员资格来自上一次 live2d-config，没声明过模型的连接不许写偏移
	if !s.Live2DHas(payload.RoomID, sc.ID) {
		return
	}
	s.Live2DSetDrag(payload.RoomID, sc.ID, *payload.X, *payload.Y)
}

// handleLive2DAction 处理表情与动作，立即广播给全房间（含自己）
//
// 瞬时事件攒 100ms 会与点击错开，频率由 120ms 门限限制；只能操作自己的模型
func (s *Service) handleLive2DAction(sc *sio.Socket, args []json.RawMessage) {
	if len(args) == 0 || len(args[0]) > 256 {
		return
	}
	var payload live2dActionPayload
	if err := json.Unmarshal(args[0], &payload); err != nil {
		return
	}
	if payload.RoomID == "" {
		return
	}

	out := live2dActionOut{RoomID: payload.RoomID, SID: sc.ID}
	switch {
	case payload.E != nil:
		index := *payload.E
		if index < 0 || index > live2dMaxExpressionIndex {
			return
		}
		out.E = &index
	case payload.G != "" && payload.I != nil:
		group := payload.G
		index := *payload.I
		if len(group) > live2dMaxMotionGroupLen || !live2dMotionGroupPattern.MatchString(group) {
			return
		}
		if index < 0 || index > live2dMaxMotionIndex {
			return
		}
		out.G = group
		out.I = &index
	default:
		return
	}

	// 频控与成员资格一步完成，没声明模型或连点太快都丢弃
	if !s.Live2DAllowAction(payload.RoomID, sc.ID) {
		return
	}
	if s.Hub == nil {
		return
	}
	s.Hub.EmitRoom(payload.RoomID, "live2d-action", out)
}

// handleLive2DRequest 回发本房间的全量快照
// join 时的推送可能早于前端 effect 挂载而丢失，需要这条补拉入口
func (s *Service) handleLive2DRequest(sc *sio.Socket, args []json.RawMessage) {
	ctx, cancel := handlerCtx()
	defer cancel()

	payload, ok := decodePayload[roomPayload](args)
	if !ok || payload.RoomID == "" {
		return
	}
	if inRoom, err := s.IsInRoom(ctx, sc.ID, payload.RoomID); err != nil || !inRoom {
		return
	}
	if s.Hub == nil {
		return
	}
	s.Hub.EmitTo(sc.ID, "live2d-snapshot", live2dSnapshotOut{
		RoomID: payload.RoomID,
		Models: live2dRows(s.Live2DSnapshot(payload.RoomID)),
		Policy: s.Live2DPolicy(payload.RoomID),
	})
}

// validateLive2DModelRef 校验模型类型与标识，空串表示合法，成员自选与房主设置共用
func (s *Service) validateLive2DModelRef(kind, modelID string) string {
	switch kind {
	case "builtin":
		if !live2dBuiltinIDPattern.MatchString(modelID) {
			return "模型标识不合法"
		}
		return ""
	case "url":
		return validateLive2DModelURL(modelID)
	case "room":
		// room 指服务端公共模型库，协议沿用旧命名；任何成员可选，但必须真实存在
		if !live2dRoomIDPattern.MatchString(modelID) {
			return "模型标识不合法"
		}
		if s.live2dModelExists != nil && !s.live2dModelExists(modelID) {
			return "该模型已不存在，请重新选择"
		}
		return ""
	default:
		return "不支持的模型类型"
	}
}

// validateLive2DModelURL 校验自定义模型地址，空串表示合法
// 只允许 http(s) 与同源绝对路径：model3.json 会按相对路径拉纹理与动作
func validateLive2DModelURL(raw string) string {
	if raw == "" {
		return "缺少模型地址"
	}
	if len(raw) > live2dMaxURLLen {
		return "模型地址过长"
	}
	if strings.HasPrefix(raw, "//") {
		return "不支持协议相对地址"
	}
	if strings.HasPrefix(raw, "/") {
		// 同源绝对路径，房主上传的模型走这个前缀
		if strings.HasSuffix(strings.ToLower(raw), ".json") {
			return ""
		}
		return "模型地址必须指向 .json"
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "模型地址无效"
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "仅支持 http/https 地址"
	}
	if !strings.HasSuffix(strings.ToLower(u.Path), ".json") {
		return "模型地址必须指向 model3.json"
	}
	return ""
}
