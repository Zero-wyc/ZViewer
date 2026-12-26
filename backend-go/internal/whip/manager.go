// Package whip 实现 OBS 30+ 的 WHIP 推流接入（RFC 9725）
//
// 推流媒体不经过本包中转：WHIP 端点只做 HTTP 信令，把 OBS 的 SDP offer 交给
// 内嵌的 Piik SFU 发布连接，由 SFU 直接接收 RTP 并转发给房间里的 WebRTC 观众。
// 这样推流与浏览器屏幕共享共用同一条 SFU 分发链路，不再需要 RTMP/FLV。
package whip

import (
	"context"
	"crypto/subtle"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"strings"
	"sync"
)

// Options 是 Manager 的装配参数
type Options struct {
	// Signal 是 Piik 桥接层，为 nil 时 WHIP 不可用
	Signal HostSignaler
	// Authorize 在推流握手前复核房间是否仍处于可推流状态（活动、投屏模式、stream-push 子模式）
	Authorize func(ctx context.Context, roomID string) bool
	Logger    *log.Logger
}

// Permit 是一间房的 WHIP 接入凭证：Permit 进 URL 路径，Token 进 Bearer 头
type Permit struct {
	RoomID string
	ID     string
	Token  string
}

type permitState struct {
	roomID string
	id     string
	token  string
}

// Manager 持有房间凭证、活动推流会话，并挂载 /whip HTTP 端点
type Manager struct {
	signal    HostSignaler
	authorize func(ctx context.Context, roomID string) bool
	logf      func(string, ...any)

	// startMu 串行化握手，避免 OBS 重试与旧会话拆除交错
	startMu sync.Mutex

	mu       sync.Mutex
	permits  map[string]*permitState
	byRoom   map[string]*permitState
	sessions map[string]*publisherSession
}

// New 构造管理器；不传 Signal 时只报告不可用，不会 panic
func New(options Options) *Manager {
	logf := func(string, ...any) {}
	if options.Logger != nil {
		logf = options.Logger.Printf
	}
	return &Manager{
		signal:    options.Signal,
		authorize: options.Authorize,
		logf:      logf,
		permits:   make(map[string]*permitState),
		byRoom:    make(map[string]*permitState),
		sessions:  make(map[string]*publisherSession),
	}
}

// Available 报告 WHIP 推流是否可用（Piik 信令与内嵌 SFU 必须已启用）
func (m *Manager) Available() bool {
	return m != nil && m.signal != nil
}

// TracksPublishing 报告是否需要按推流在线状态驱动房间心跳
func (m *Manager) TracksPublishing() bool {
	return m != nil && m.signal != nil
}

// EnsurePermit 为一间房登记或复用 WHIP 凭证
//
// existingID 是房间表里已有的 streamKey（permit），合法时沿用，OBS 里已填的地址不会失效；
// 凭证只存在内存里，进程重启后重新获取配置即可恢复，旧令牌自动作废
func (m *Manager) EnsurePermit(roomID, existingID string) (Permit, error) {
	if m == nil || m.signal == nil {
		return Permit{}, errors.New("WHIP 推流未启用")
	}
	var stopOld *publisherSession
	m.mu.Lock()
	if current, ok := m.byRoom[roomID]; ok {
		if existingID == "" || current.id == existingID {
			permit := Permit{RoomID: current.roomID, ID: current.id, Token: current.token}
			m.mu.Unlock()
			return permit, nil
		}
		delete(m.permits, current.id)
		if session := m.sessions[current.id]; session != nil {
			stopOld = session
			delete(m.sessions, current.id)
		}
		current.id = existingID
		m.permits[current.id] = current
		permit := Permit{RoomID: current.roomID, ID: current.id, Token: current.token}
		m.mu.Unlock()
		stopOld.stop()
		return permit, nil
	}
	id := existingID
	if len(id) != StreamKeyLength {
		id = GenerateStreamKey()
	}
	if _, conflict := m.permits[id]; conflict {
		id = GenerateStreamKey()
	}
	state := &permitState{roomID: roomID, id: id, token: generateToken()}
	m.permits[id] = state
	m.byRoom[roomID] = state
	permit := Permit{RoomID: roomID, ID: id, Token: state.token}
	m.mu.Unlock()
	return permit, nil
}

// PermitByRoom 返回已登记的凭证，没有时 ok=false
func (m *Manager) PermitByRoom(roomID string) (Permit, bool) {
	if m == nil {
		return Permit{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	current, ok := m.byRoom[roomID]
	if !ok {
		return Permit{}, false
	}
	return Permit{RoomID: current.roomID, ID: current.id, Token: current.token}, true
}

// IsPublishing 报告该 permit 是否有活动推流（房间层以 streamKey 作为 key 查询）
func (m *Manager) IsPublishing(key string) bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	session := m.sessions[key]
	m.mu.Unlock()
	return session.alive()
}

// StopPublishing 断开该 permit 的活动推流，返回是否确实断开了一路
func (m *Manager) StopPublishing(key string) bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	session := m.sessions[key]
	delete(m.sessions, key)
	m.mu.Unlock()
	if session == nil || !session.alive() {
		return false
	}
	session.stop()
	return true
}

// RevokeRoom 收回房间凭证并断开推流，切离 OBS 推流或关房时调用
func (m *Manager) RevokeRoom(roomID string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	current, ok := m.byRoom[roomID]
	var session *publisherSession
	if ok {
		session = m.sessions[current.id]
		delete(m.sessions, current.id)
		delete(m.permits, current.id)
		delete(m.byRoom, roomID)
	}
	m.mu.Unlock()
	if session != nil {
		session.stop()
	}
	if m.signal != nil {
		_ = m.signal.SetRoomSfuOnly(roomID, false)
	}
}

// removeSession 只在会话仍是当前映射时清理，避免旧会话的收尾覆盖新会话
func (m *Manager) removeSession(permitID string, session *publisherSession) {
	m.mu.Lock()
	if m.sessions[permitID] == session {
		delete(m.sessions, permitID)
	}
	m.mu.Unlock()
}

// Close 断开全部推流会话并释放凭证，进程退出时调用
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.startMu.Lock()
	defer m.startMu.Unlock()
	m.mu.Lock()
	sessions := make([]*publisherSession, 0, len(m.sessions))
	for id, session := range m.sessions {
		sessions = append(sessions, session)
		delete(m.sessions, id)
	}
	rooms := make([]string, 0, len(m.byRoom))
	for roomID := range m.byRoom {
		rooms = append(rooms, roomID)
	}
	m.permits = make(map[string]*permitState)
	m.byRoom = make(map[string]*permitState)
	m.mu.Unlock()
	for _, session := range sessions {
		session.stop()
	}
	if m.signal != nil {
		for _, roomID := range rooms {
			_ = m.signal.SetRoomSfuOnly(roomID, false)
		}
	}
}

// Register 把 WHIP 端点挂到主 HTTP 多路复用器上
func (m *Manager) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /whip/{permit}", m.handleDescribe)
	mux.HandleFunc("POST /whip/{permit}", m.handleOffer)
	mux.HandleFunc("OPTIONS /whip/{permit}", m.handleOptions)
	mux.HandleFunc("GET /whip/{permit}/{generation}", m.handleDescribeSession)
	mux.HandleFunc("DELETE /whip/{permit}/{generation}", m.handleDelete)
	mux.HandleFunc("OPTIONS /whip/{permit}/{generation}", m.handleOptions)
}

func (m *Manager) permitFor(r *http.Request) (permitState, bool) {
	id := r.PathValue("permit")
	m.mu.Lock()
	current, ok := m.permits[id]
	if !ok {
		m.mu.Unlock()
		return permitState{}, false
	}
	copied := *current
	m.mu.Unlock()
	return copied, true
}

func bearerToken(r *http.Request) string {
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	scheme, token, ok := strings.Cut(header, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(token)
}

// authorizeRequest 校验资源标识与 Bearer 令牌，失败时已写出响应
func (m *Manager) authorizeRequest(w http.ResponseWriter, r *http.Request) (permitState, bool) {
	if !m.Available() {
		writeError(w, http.StatusServiceUnavailable, "WHIP 推流未启用")
		return permitState{}, false
	}
	permit, ok := m.permitFor(r)
	if !ok {
		writeError(w, http.StatusNotFound, "推流地址无效")
		return permitState{}, false
	}
	token := bearerToken(r)
	if token == "" || subtle.ConstantTimeCompare([]byte(token), []byte(permit.token)) != 1 {
		w.Header().Set("WWW-Authenticate", `Bearer realm="zviewer-whip"`)
		writeError(w, http.StatusUnauthorized, "推流令牌无效")
		return permitState{}, false
	}
	return permit, true
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, message)
}

func (m *Manager) handleOptions(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Allow", "GET, HEAD, POST, OPTIONS, DELETE")
	w.Header().Set("Accept-Post", "application/sdp")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	w.WriteHeader(http.StatusNoContent)
}

// handleDescribe 是 GET/HEAD /whip/{permit}：告知调用方这里接受 SDP 推流
func (m *Manager) handleDescribe(w http.ResponseWriter, r *http.Request) {
	if _, ok := m.authorizeRequest(w, r); !ok {
		return
	}
	w.Header().Set("Accept-Post", "application/sdp")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "WHIP endpoint ready")
}

// handleDescribeSession 是 GET /whip/{permit}/{generation}：查询这一代操作是否还活着
func (m *Manager) handleDescribeSession(w http.ResponseWriter, r *http.Request) {
	permit, ok := m.authorizeRequest(w, r)
	if !ok {
		return
	}
	generation := r.PathValue("generation")
	m.mu.Lock()
	session := m.sessions[permit.id]
	m.mu.Unlock()
	if session == nil || session.generation != generation || !session.alive() {
		writeError(w, http.StatusNotFound, "推流会话不存在")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, "active")
}

// handleOffer 是 POST /whip/{permit}：接收 SDP offer，返回 201 + SDP answer + Location
func (m *Manager) handleOffer(w http.ResponseWriter, r *http.Request) {
	permit, ok := m.authorizeRequest(w, r)
	if !ok {
		return
	}
	if m.authorize != nil && !m.authorize(r.Context(), permit.roomID) {
		writeError(w, http.StatusForbidden, "房间当前不允许 WHIP 推流")
		return
	}
	contentType := r.Header.Get("Content-Type")
	if mediaType, _, err := mime.ParseMediaType(contentType); err != nil || !strings.EqualFold(mediaType, "application/sdp") {
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type 必须是 application/sdp")
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 512<<10))
	if err != nil {
		writeError(w, http.StatusBadRequest, "读取 offer 失败")
		return
	}
	offer := normalizeOfferSDP(string(body))
	if offer == "" {
		writeError(w, http.StatusBadRequest, "offer 不能为空")
		return
	}
	info, err := inspectOffer(offer)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	m.startMu.Lock()
	defer m.startMu.Unlock()

	// OBS 停止后快速重推时旧会话的 DELETE 可能还没到，直接替换旧会话
	m.mu.Lock()
	previous := m.sessions[permit.id]
	delete(m.sessions, permit.id)
	m.mu.Unlock()
	if previous != nil {
		previous.stop()
	}

	session, err := startPublisherSession(m.signal, Permit{RoomID: permit.roomID, ID: permit.id, Token: permit.token}, offer, info, m.logf, func(closed *publisherSession) {
		m.removeSession(permit.id, closed)
	})
	if err != nil {
		m.logf("[whip] 推流握手失败：room=%s permit=%s err=%v", permit.roomID, permit.id, err)
		status := http.StatusBadGateway
		if strings.Contains(err.Error(), "HOST_ALREADY_CONNECTED") {
			status = http.StatusConflict
		}
		writeError(w, status, "无法建立 WHIP 推流："+err.Error())
		return
	}
	m.mu.Lock()
	m.sessions[permit.id] = session
	m.mu.Unlock()

	w.Header().Set("Content-Type", "application/sdp")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Location", "/whip/"+permit.id+"/"+session.generation)
	w.WriteHeader(http.StatusCreated)
	_, _ = io.WriteString(w, session.answer)
}

// handleDelete 是 DELETE /whip/{permit}/{generation}：停止推流，OBS 停流时调用
func (m *Manager) handleDelete(w http.ResponseWriter, r *http.Request) {
	permit, ok := m.authorizeRequest(w, r)
	if !ok {
		return
	}
	generation := r.PathValue("generation")
	m.mu.Lock()
	session := m.sessions[permit.id]
	if session != nil && session.generation != generation {
		session = nil
	}
	if session != nil {
		delete(m.sessions, permit.id)
	}
	m.mu.Unlock()
	if session == nil || !session.alive() {
		writeError(w, http.StatusNotFound, "推流会话不存在")
		return
	}
	session.stop()
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
}
