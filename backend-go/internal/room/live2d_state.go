package room

import (
	"math"
	"sort"
	"sync"
	"time"
)

// Live2D 悬浮层的运行时状态：按 socket 组织、15Hz 高频写入、重启即丢
// 独立于 RuntimeState，不与播放状态共用 Service.mu；模型选择由前端本地保存
const (
	// live2dMaxModels 是房间内模型数量上限：超过 12 个视频区摆不开，下行带宽也会线性增长
	live2dMaxModels = 12
	// live2dMaxURLLen 是自定义模型地址长度上限，512 够放下带查询串的 CDN 地址
	live2dMaxURLLen = 512
	// live2dStaleAfter 是断连但未收到断开事件时的剔除时限
	live2dStaleAfter = 20 * time.Second
	// live2dMinStateGap 是单连接上报指针的最小间隔（25Hz 上限）
	// 客户端按 15Hz 发，超频的一律丢弃
	live2dMinStateGap = 40 * time.Millisecond
	// live2dMinActionGap 是单连接触发表情/动作的最小间隔（120ms，约 8Hz）
	live2dMinActionGap = 120 * time.Millisecond
	// live2dMaxExpressionIndex 是表情下标上限：模型表情极少超过 20，63 只用来挡住巨大下标
	live2dMaxExpressionIndex = 63
	// live2dMaxMotionIndex 是动作下标上限（一个动作组里的条目数）
	live2dMaxMotionIndex = 63
	// live2dMaxMotionGroupLen 是动作组名长度上限（motions 的 key，如 "Idle"）
	live2dMaxMotionGroupLen = 32

	// live2dFlushInterval 是下行合并间隔：Emit 同步写 ws，逐帧直发会被单个慢连接拖住整个房间
	live2dFlushInterval = 100 * time.Millisecond

	live2dMinScale = 0.2
	live2dMaxScale = 4.0
	// live2dDefaultAR 是默认宽高比（16:9），只用于还没上报过指针的成员
	live2dDefaultAR = 1.78
	// live2dDefaultEyes 是「没在做动捕」时的睁眼程度（1 = 全睁）
	live2dDefaultEyes = 1.0
	// live2dDefaultPose 是表情细节与歪头的中性值：协议里 0 表示撇嘴、皱眉、向左歪到底，未动捕时必须给 0.5
	live2dDefaultPose = 0.5
	// 姿态数组的两种长度：老客户端 3 项（嘴形、眉毛、滚转），新客户端 12 项（追加 3D 头部与眼球）
	// 按长度取，不做版本协商
	live2dPoseBaseLen = 3
	live2dPoseFullLen = 12
	// live2dPoseFlagsLen 是「带位掩码」的长度：12 个值 + 1 个标记
	live2dPoseFlagsLen = 13
	// live2dFaceTTL 是停止转发面部数据的时限：过期后不再下发 m/e，客户端据此交还嘴眼控制权
	// 不能改发 0，否则会锁死为不眨眼
	live2dFaceTTL = 600 * time.Millisecond

	// live2dMinPokeGap 是「戳别人」的最小间隔，比对自身动作的门限宽
	live2dMinPokeGap = 600 * time.Millisecond

	// live2dMinDragGap 是拖拽偏移上报的最小间隔，只用于挡高频灌包
	live2dMinDragGap = 40 * time.Millisecond

	// 拖拽偏移的钳制范围（相对视口的比例，正数向右、向下）
	// 与前端 core/drag.ts 的 LIVE2D_DRAG_* 保持一致
	live2dDragXLimit = 0.45
	live2dDragYMin   = -0.55
	live2dDragYMax   = 0.10
)

// live2dMember 是一个成员在当前房间里的模型状态
type live2dMember struct {
	SocketID string
	// Identity 是用户稳定标识（u:<userId> / g:<guestId>，空串表示无法识别）
	// 同一 Identity 只保留一个角色，重新声明时顶替旧记录，不参与下发
	Identity string
	Name     string
	Kind     string // builtin | url | room（room = 房主上传到本房间的模型）
	ModelID  string
	Scale    float64
	// Ord 是排位序号，客户端据此等距摆位，各端布局才一致
	// 服务端在成员首次 set 时分配，房间内单调递增
	Ord int64

	// X、Y 是归一化注视目标（0~1，相对整个视口），AR 是上报者的宽高比
	X  float64
	Y  float64
	AR float64

	// Mouth、Eyes 是动捕上报的张嘴幅度与睁眼程度（0~1），服务端只转发与钳制
	// 动捕关闭后客户端停止上报，值保持最后一帧
	Mouth float64
	Eyes  float64
	// Form、Brow、Roll 是动捕上报的嘴形、眉毛、歪头（0~1，0.5 为中性），只做长度校验与钳制
	Form float64
	Brow float64
	Roll float64
	// HeadX、HeadY 是 3D 头部偏航与俯仰，OffX、OffY、Depth 是 6DOF 平移
	// GazeX、GazeY 是眼球，EyeL、EyeR 是睁眼程度，中性值为 0.5 或 1
	// 属于追加字段，老客户端不发，按数组长度决定是否下发
	HeadX float64
	HeadY float64
	OffX  float64
	OffY  float64
	Depth float64
	GazeX float64
	GazeY float64
	EyeL  float64
	EyeR  float64
	// PoseFlags 标记这一帧哪些通道有效（1 = 3D 头部，2 = 眼球），必须显式传
	// 关掉 3D 的客户端仍会发中值，收端照写会把头部钉在正前方
	PoseFlags int
	// faceAt 是最近一次收到面部数据的时刻，只用于判断要不要继续转发 m/e/p
	faceAt time.Time

	// VoiceMouth、voiceAt 是语音口型，只驱动嘴
	// 与 Mouth 分开：语音没有睁眼与挑眉数据，走面部通道会让客户端接管整脸，说话期间不再眨眼
	// 下行形状也不同，只发 m 一项
	VoiceMouth float64
	voiceAt    time.Time

	// DragX、DragY 是相对槽位基准位置的偏移（视口比例，正数向右、向下）
	// 用相对量而非绝对坐标：有人进出时槽位会重排，偏移随人走才能保持视觉位置
	DragX float64
	DragY float64
	// dragAt 只用于拖拽上报的频控，不参与下发
	dragAt time.Time

	// pendingAdd 表示这一轮 flush 要以 add 行下发
	// 新成员、换过模型的成员都置位，只动指针的成员走 upd 行
	pendingAdd bool
	dirty      bool
	// dirtyDrag 表示这一轮要补发拖拽行：指针与面部走 u 行、拖拽走 d 行，形状不同不能共用脏标记
	dirtyDrag bool
	lastState time.Time
	// lastAction 只用于表情频控，不参与下发
	lastAction time.Time
	// lastPoke 只用于戳别人的频控，与自己的动作各算各的
	// 共用一个时间戳会让戳完立刻做表情被吞掉
	lastPoke  time.Time
	updatedAt time.Time
}

type live2dRoom struct {
	models map[string]*live2dMember
	// replaced 是被同用户其他连接顶替的 socketId，下一轮 flush 以 rem 行下发
	// store 不持有 Hub，不能在锁内广播，只能攒到 FlushLive2D 统一出口
	replaced []string
}

// TakeReplaced 取出并清空被顶替的 socketId（调用方负责下发 rem 行）
func (st *live2dStore) TakeReplaced(roomID string) []string {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil || len(r.replaced) == 0 {
		return nil
	}
	out := r.replaced
	r.replaced = nil
	return out
}

// nextOrdLocked 取最小的未占用排位（调用方须持锁）
// 用最小空闲位而非递增计数：隐藏再显示的用户要回原位，否则排到队尾，人一多就被挤出前端只渲染前 N 个的名额
func (r *live2dRoom) nextOrdLocked() int64 {
	used := make(map[int64]struct{}, len(r.models))
	for _, m := range r.models {
		used[m.Ord] = struct{}{}
	}
	for ord := int64(1); ; ord++ {
		if _, taken := used[ord]; !taken {
			return ord
		}
	}
}

// pendingAddRow 表示这一轮以 add 行下发
// TakeDirty 返回清位前的拷贝，所以这里读到的是本轮状态
func (m live2dMember) pendingAddRow() bool { return m.pendingAdd }

// stateDirtyRow 与 dragDirtyRow 同理：读到的是本轮要不要发这一类行
func (m live2dMember) stateDirtyRow() bool { return m.dirty }
func (m live2dMember) dragDirtyRow() bool  { return m.dirtyDrag }

type live2dStore struct {
	mu    sync.Mutex
	rooms map[string]*live2dRoom
	// policies 按房间存角色策略，与 rooms 分开：房内没人声明模型时 rooms 条目会被删掉，策略要留着
	policies map[string]live2dPolicy
}

func newLive2DStore() *live2dStore {
	return &live2dStore{
		rooms:    make(map[string]*live2dRoom),
		policies: make(map[string]live2dPolicy),
	}
}

func (st *live2dStore) roomLocked(roomID string) *live2dRoom {
	r := st.rooms[roomID]
	if r == nil {
		r = &live2dRoom{models: make(map[string]*live2dMember)}
		st.rooms[roomID] = r
	}
	return r
}

// Set 写入或更新成员的模型声明，房间已满时返回 false；更新已有成员不受容量限制
// 同一 Identity 已有其他 socket 时顶替旧记录：新连接接住旧排位，旧 socketId 进入 replaced，下一轮 flush 下发 rem
func (st *live2dStore) Set(roomID string, m live2dMember, now time.Time) bool {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.roomLocked(roomID)
	// 先归并同身份记录再判容量：顶替会腾出一个名额，不该因为满了把这次声明挡回去
	if m.Identity != "" {
		for id, old := range r.models {
			if id == m.SocketID || old.Identity != m.Identity {
				continue
			}
			// 接住旧排位：换设备或重连不该让位置跳到队尾，队尾还可能掉出前端的前 N 个名额
			m.Ord = old.Ord
			delete(r.models, id)
			r.replaced = append(r.replaced, id)
			break
		}
	}

	if existing := r.models[m.SocketID]; existing != nil {
		// 保留排位、指针与面部状态：换模型不该让人换个位置站着，也不该在换模型的一瞬间闭眼
		existing.Name = m.Name
		existing.Kind = m.Kind
		existing.ModelID = m.ModelID
		existing.Scale = m.Scale
		existing.pendingAdd = true
		existing.dirty = true
		existing.updatedAt = now
		return true
	}
	if len(r.models) >= live2dMaxModels {
		return false
	}
	if m.Ord == 0 {
		m.Ord = r.nextOrdLocked()
	}
	if m.AR <= 0 {
		m.AR = live2dDefaultAR
	}
	// Eyes 为零值意味着构造时没填，按全睁处理；真正的闭眼只来自 UpdateState
	if m.Eyes <= 0 {
		m.Eyes = live2dDefaultEyes
	}
	// 表情细节的零值在协议里是撇嘴加皱眉加歪到底，未填时补中性值，真实读数只来自 UpdateState
	if m.Form == 0 {
		m.Form = live2dDefaultPose
	}
	if m.Brow == 0 {
		m.Brow = live2dDefaultPose
	}
	if m.Roll == 0 {
		m.Roll = live2dDefaultPose
	}
	// 3D 与眼球同理：零值表示没填，不是转到极限；睁眼程度的中性是 1
	if m.HeadX == 0 {
		m.HeadX = live2dDefaultPose
	}
	if m.HeadY == 0 {
		m.HeadY = live2dDefaultPose
	}
	if m.OffX == 0 {
		m.OffX = live2dDefaultPose
	}
	if m.OffY == 0 {
		m.OffY = live2dDefaultPose
	}
	if m.Depth == 0 {
		m.Depth = live2dDefaultPose
	}
	if m.GazeX == 0 {
		m.GazeX = live2dDefaultPose
	}
	if m.GazeY == 0 {
		m.GazeY = live2dDefaultPose
	}
	if m.EyeL <= 0 {
		m.EyeL = live2dDefaultEyes
	}
	if m.EyeR <= 0 {
		m.EyeR = live2dDefaultEyes
	}
	m.pendingAdd = true
	m.dirty = true
	m.updatedAt = now
	r.models[m.SocketID] = &m
	return true
}

// DropModel 摘掉所有使用该公共库模型的成员，返回 roomID → socketId
// 公共库是全局的，删除者可能不在使用它的房间里，只能由服务端扫全部房间；只处理 kind=room 的记录
func (st *live2dStore) DropModel(modelID string) map[string][]string {
	st.mu.Lock()
	defer st.mu.Unlock()

	out := make(map[string][]string)
	for roomID, r := range st.rooms {
		var gone []string
		for sid, m := range r.models {
			if m.Kind != "room" || m.ModelID != modelID {
				continue
			}
			delete(r.models, sid)
			gone = append(gone, sid)
		}
		if len(gone) == 0 {
			continue
		}
		if len(r.models) == 0 {
			delete(st.rooms, roomID)
		}
		sort.Strings(gone)
		out[roomID] = gone
	}
	return out
}

// Has 是热路径上的成员资格判断：不查库、不碰 Service.mu
func (st *live2dStore) Has(roomID, socketID string) bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	r := st.rooms[roomID]
	if r == nil {
		return false
	}
	_, ok := r.models[socketID]
	return ok
}

// live2dStateUpdate 是一次指针上报
// Mouth、Eyes 用指针表示本帧是否带面部数据：动捕关闭后必须保持原值，清零会让鼠标一动就闭嘴
type live2dStateUpdate struct {
	X, Y, AR    float64
	Mouth, Eyes *float64
	// Pose 是 [嘴形, 眉毛, 歪头]，0~1 编码；长度不足 3 时整条忽略
	Pose []float64
	// VoiceMouth 是只有嘴型的语音上报
	// 与 Mouth 分开：Mouth 出现即表示整脸归动捕管，语音只驱动嘴
	// 客户端互斥发送，服务端按通道分别记录与转发
	VoiceMouth *float64
}

// UpdateState 写入指针位置（和面部姿态），返回 false 表示被丢弃（不在房 / 超出频率）
func (st *live2dStore) UpdateState(roomID, socketID string, u live2dStateUpdate, now time.Time) bool {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return false
	}
	m := r.models[socketID]
	if m == nil {
		return false
	}
	if !m.lastState.IsZero() && now.Sub(m.lastState) < live2dMinStateGap {
		return false
	}
	m.lastState = now
	m.X = clampFloat(u.X, 0, 1)
	m.Y = clampFloat(u.Y, 0, 1)
	m.AR = clampFloat(u.AR, 0.2, 6)
	if u.Mouth != nil {
		m.Mouth = clampFloat(*u.Mouth, 0, 1)
	}
	if u.Eyes != nil {
		m.Eyes = clampFloat(*u.Eyes, 0, 1)
	}
	// 长度不足整条忽略：错位数组会把嘴形写进眉毛；前 3 项为老协议，后 9 项仅在长度足够时读取
	if len(u.Pose) >= live2dPoseBaseLen {
		m.Form = clampFloat(u.Pose[0], 0, 1)
		m.Brow = clampFloat(u.Pose[1], 0, 1)
		m.Roll = clampFloat(u.Pose[2], 0, 1)
		// 先归零：这一帧没带掩码就等于 3D 与眼球都不接管
		// 不归零的话，用户切回老客户端或关掉开关后，接收端会一直按上一帧的有效位写头部
		m.PoseFlags = 0
	}
	if len(u.Pose) >= live2dPoseFullLen {
		m.HeadX = clampFloat(u.Pose[3], 0, 1)
		m.HeadY = clampFloat(u.Pose[4], 0, 1)
		m.OffX = clampFloat(u.Pose[5], 0, 1)
		m.OffY = clampFloat(u.Pose[6], 0, 1)
		m.Depth = clampFloat(u.Pose[7], 0, 1)
		m.GazeX = clampFloat(u.Pose[8], 0, 1)
		m.GazeY = clampFloat(u.Pose[9], 0, 1)
		m.EyeL = clampFloat(u.Pose[10], 0, 1)
		m.EyeR = clampFloat(u.Pose[11], 0, 1)
		// 第 13 位是可用性位掩码；老客户端没有这一位，按 0（都不接管）处理
		if len(u.Pose) >= live2dPoseFlagsLen {
			m.PoseFlags = int(clampFloat(u.Pose[12], 0, 3))
		}
	}
	if u.VoiceMouth != nil {
		m.VoiceMouth = clampFloat(*u.VoiceMouth, 0, 1)
		m.voiceAt = now
	}
	if u.Mouth != nil || u.Eyes != nil || len(u.Pose) >= live2dPoseBaseLen {
		m.faceAt = now
	}
	m.dirty = true
	return true
}

// SetDrag 写入拖拽偏移，被丢弃时返回 false（不在房 / 超频）
// 偏移归属由 socket id 决定，payload 不含 sid，无法伪造他人位置
func (st *live2dStore) SetDrag(roomID, socketID string, dx, dy float64, now time.Time) bool {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return false
	}
	m := r.models[socketID]
	if m == nil {
		return false
	}
	if !m.dragAt.IsZero() && now.Sub(m.dragAt) < live2dMinDragGap {
		return false
	}
	m.dragAt = now
	m.DragX = clampFloat(dx, -live2dDragXLimit, live2dDragXLimit)
	m.DragY = clampFloat(dy, live2dDragYMin, live2dDragYMax)
	m.dirtyDrag = true
	// 不动 updatedAt：它是成员还活着的证据，拖拽不是
	return true
}

// AllowAction 判断这条连接能否触发表情（120ms 门限），兼作成员资格检查
func (st *live2dStore) AllowAction(roomID, socketID string, now time.Time) bool {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return false
	}
	m := r.models[socketID]
	if m == nil {
		return false
	}
	if !m.lastAction.IsZero() && now.Sub(m.lastAction) < live2dMinActionGap {
		return false
	}
	m.lastAction = now
	return true
}

// AllowPoke 判定能否「戳别人」并记录时间，同时校验成员资格
func (st *live2dStore) AllowPoke(roomID, socketID string, now time.Time) bool {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return false
	}
	m := r.models[socketID]
	if m == nil {
		return false
	}
	if !m.lastPoke.IsZero() && now.Sub(m.lastPoke) < live2dMinPokeGap {
		return false
	}
	m.lastPoke = now
	return true
}

func (st *live2dStore) Remove(roomID, socketID string) bool {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return false
	}
	if _, ok := r.models[socketID]; !ok {
		return false
	}
	delete(r.models, socketID)
	if len(r.models) == 0 {
		// 空房间不占内存：下次重建即可（排位从 1 重新分配）
		delete(st.rooms, roomID)
	}
	return true
}

// Snapshot 返回按 Ord 升序的成员列表（各端据此排位）
func (st *live2dStore) Snapshot(roomID string) []live2dMember {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return nil
	}
	out := make([]live2dMember, 0, len(r.models))
	for _, m := range r.models {
		out = append(out, *m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Ord < out[j].Ord })
	return out
}

// TakeDirty 取出并清空本轮变更；pendingAdd 的成员会被标成「已通告」
func (st *live2dStore) TakeDirty(roomID string) []live2dMember {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return nil
	}
	var out []live2dMember
	for _, m := range r.models {
		if !m.dirty && !m.dirtyDrag {
			continue
		}
		cp := *m
		out = append(out, cp)
		m.dirty = false
		m.pendingAdd = false
		m.dirtyDrag = false
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Ord < out[j].Ord })
	return out
}

// Rooms 返回当前有模型状态的房间（合并下发时遍历用）
func (st *live2dStore) Rooms() []string {
	st.mu.Lock()
	defer st.mu.Unlock()

	out := make([]string, 0, len(st.rooms))
	for id := range st.rooms {
		out = append(out, id)
	}
	return out
}

// PruneStale 剔除「连接已断且很久没动静」的成员，返回被删的 socketID
func (st *live2dStore) PruneStale(roomID string, online func(string) bool, ttl time.Duration, now time.Time) []string {
	st.mu.Lock()
	defer st.mu.Unlock()

	r := st.rooms[roomID]
	if r == nil {
		return nil
	}
	var removed []string
	for id, m := range r.models {
		stale := now.Sub(m.updatedAt) > ttl
		if online != nil && online(id) {
			continue
		}
		if !stale {
			continue
		}
		delete(r.models, id)
		removed = append(removed, id)
	}
	if len(r.models) == 0 {
		delete(st.rooms, roomID)
	}
	return removed
}

func (st *live2dStore) DeleteRoom(roomID string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	delete(st.rooms, roomID)
	delete(st.policies, roomID)
}

func (st *live2dStore) Count(roomID string) int {
	st.mu.Lock()
	defer st.mu.Unlock()
	if r := st.rooms[roomID]; r != nil {
		return len(r.models)
	}
	return 0
}

func clampFloat(v, lo, hi float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// Live2DSet 声明/更新一个成员的模型，返回 false 表示房间已满
func (s *Service) Live2DSet(roomID string, m live2dMember) bool {
	if s == nil || s.live2d == nil {
		return false
	}
	return s.live2d.Set(roomID, m, time.Now())
}

func (s *Service) Live2DRemove(roomID, socketID string) bool {
	if s == nil || s.live2d == nil {
		return false
	}
	return s.live2d.Remove(roomID, socketID)
}

func (s *Service) Live2DHas(roomID, socketID string) bool {
	if s == nil || s.live2d == nil {
		return false
	}
	return s.live2d.Has(roomID, socketID)
}

func (s *Service) Live2DUpdateState(roomID, socketID string, u live2dStateUpdate, now time.Time) bool {
	if s == nil || s.live2d == nil {
		return false
	}
	return s.live2d.UpdateState(roomID, socketID, u, now)
}

// Live2DSetDrag 写入拖拽偏移（本人），返回 false 表示被丢弃（不在房 / 超频）
func (s *Service) Live2DSetDrag(roomID, socketID string, dx, dy float64) bool {
	if s == nil || s.live2d == nil {
		return false
	}
	return s.live2d.SetDrag(roomID, socketID, dx, dy, time.Now())
}

// Live2DAllowAction 是 AllowAction 的 Service 包装（频控与成员资格）
func (s *Service) Live2DAllowAction(roomID, socketID string) bool {
	if s == nil || s.live2d == nil {
		return false
	}
	return s.live2d.AllowAction(roomID, socketID, time.Now())
}

// Live2DAllowPoke 是「戳别人」的频控与成员资格判定
func (s *Service) Live2DAllowPoke(roomID, socketID string) bool {
	if s == nil || s.live2d == nil {
		return false
	}
	return s.live2d.AllowPoke(roomID, socketID, time.Now())
}

func (s *Service) Live2DSnapshot(roomID string) []live2dMember {
	if s == nil || s.live2d == nil {
		return nil
	}
	return s.live2d.Snapshot(roomID)
}

func (s *Service) Live2DCount(roomID string) int {
	if s == nil || s.live2d == nil {
		return 0
	}
	return s.live2d.Count(roomID)
}

// Live2DModelRemoved 处理公共库模型被删除后的收尾：摘掉使用该模型的成员、关闭指向它的统一角色并广播
// 放在 room 包而非 api：名册、策略与 Hub 都在这里
func (s *Service) Live2DModelRemoved(modelID string) {
	if s == nil || s.live2d == nil {
		return
	}
	dropped := s.live2d.DropModel(modelID)
	unifiedOff := s.live2d.ClearUnifiedModel(modelID)
	if s.Hub == nil {
		return
	}
	for roomID, sids := range dropped {
		// 先让画面消失（rem），再说明原因：只发 rem 的话，本人只会看到自己的
		// 角色凭空不见，还以为是自己掉线或对方网络问题
		s.Hub.EmitRoom(roomID, "live2d-patch", live2dPatchOut{RoomID: roomID, Rem: sids})
		s.Hub.EmitRoom(roomID, "live2d-model-removed", live2dModelRemovedOut{
			RoomID:  roomID,
			ModelID: modelID,
		})
	}
	for _, roomID := range unifiedOff {
		// 读策略必须放在锁外：ClearUnifiedModel 已经返回并解锁，这里再取一次
		s.Hub.EmitRoom(roomID, "live2d-policy", live2dPolicyOut{
			RoomID: roomID,
			Policy: s.Live2DPolicy(roomID),
		})
	}
}

// FlushLive2D 把本轮累积的变更合成一条 live2d-patch 下发，由 Broadcaster
// 按 live2dFlushInterval 调用；空房间跳过
func (s *Service) FlushLive2D() {
	if s == nil || s.Hub == nil || s.live2d == nil {
		return
	}
	now := time.Now()
	for _, roomID := range s.live2d.Rooms() {
		if s.Hub.MemberCount(roomID) == 0 {
			// 没人收：把脏标记清掉，否则人回来时会一次性涌出几百帧
			s.live2d.TakeDirty(roomID)
			continue
		}
		removed := s.live2d.TakeReplaced(roomID)
		removed = append(removed, s.live2d.PruneStale(roomID, s.Hub.Connected, live2dStaleAfter, now)...)
		changed := s.live2d.TakeDirty(roomID)
		if len(changed) == 0 && len(removed) == 0 {
			continue
		}
		patch := live2dPatchOut{RoomID: roomID, Rem: removed}
		for _, m := range changed {
			// add 行自带拖拽偏移，不必再补一条 d 行
			if m.pendingAddRow() {
				patch.Add = append(patch.Add, live2dRow(m))
				continue
			}
			if m.stateDirtyRow() {
				patch.Upd = append(patch.Upd, live2dStateRow(m, now))
			}
			if m.dragDirtyRow() {
				patch.Drag = append(patch.Drag, live2dDragRow(m))
			}
		}
		// 只改了拖拽的成员也会进 changed，但三类行都可能为空（例如读数与上次
		// 完全相同）：那时没必要发一条空 patch 让房间每人多解析一次
		if len(patch.Upd) == 0 && len(patch.Add) == 0 && len(patch.Drag) == 0 && len(patch.Rem) == 0 {
			continue
		}
		s.Hub.EmitRoom(roomID, "live2d-patch", patch)
	}
}

func roundTo(v float64, digits int) float64 {
	pow := math.Pow10(digits)
	return math.Round(v*pow) / pow
}
