// Package piikbridge 把 Piik 的 /signal 信令端点接进 ZViewer
//
// Piik 的房间模型是 5 位数字房间码加房主 token 与观众 grant，ZViewer 是
// 字符串 roomId 加 socket.io 会话与自己的准入策略，两边都不改。桥接层做三件事：
//
//  1. 房间映射：一个 ZViewer 房间换一个 Piik 房间码，凭证只经带鉴权的 REST 下发
//  2. 站点通行证：/signal 升级时用一枚短期 HttpOnly cookie 表示浏览器刚通过 ZViewer 鉴权
//  3. Origin：同源判定在本层做完，再以规范化来源交给 Piik
//
// 媒体面不在 S1 范围内，只要求握手与认证链路通
package piikbridge

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"

	"zviewer/backend/internal/piik/server/protocol"
	"zviewer/backend/internal/piik/server/room"
	"zviewer/backend/internal/piik/server/sfu"
	"zviewer/backend/internal/piik/server/signal"
)

const (
	// SignalPath 是 Piik 客户端写死的信令路径
	SignalPath = "/signal"

	// 空房保留时长，从房主与观众全掉线后开始计时，够一次浏览器重连
	defaultRoomEmptyTimeout = 10 * time.Minute
	// 单房间观众上限由协议钉死
	defaultMaxViewersPerRoom = protocol.MaxViewersPerRoomLimit
	// 房间码只有 9000 个，取一半留出旧实现并行运行的空间
	defaultMaxRooms = room.Capacity / 2

	// roomDatabaseName 是 Piik 房间库在状态目录里的文件名
	roomDatabaseName = "piik-rooms.sqlite"
)

// ErrNoRoom 表示该 ZViewer 房间还没有 Piik 房间，房主没开播或空房已回收
var ErrNoRoom = errors.New("piik room is not open")

// ErrClosed 表示桥接层已关闭
var ErrClosed = errors.New("piik bridge is closed")

// Credentials 是给浏览器的一份房间凭证，Role 决定 Token 与 Grant 哪个有效
type Credentials struct {
	RoomID string
	Role   string
	Token  string
	Grant  string
}

// Options 是桥接层的装配参数，零值可用
type Options struct {
	// PublicBaseURL 仅用于生成邀请链接，不参与鉴权
	PublicBaseURL *url.URL
	// AllowedOrigins 是 CORS_ORIGIN 显式列出的来源，与同源判定并存
	AllowedOrigins []string
	// AllowAllOrigins 对应 CORS_ORIGIN=*，不限制来源
	AllowAllOrigins bool
	// ICE 是下发给浏览器的 ICE 配置，为零时用默认公共 STUN
	ICE protocol.IceConfig
	// RoomEmptyTimeout 为零时取 10 分钟
	RoomEmptyTimeout  time.Duration
	MaxRooms          int
	MaxViewersPerRoom int
	// TicketSecret 是站点通行证的签名密钥，为空时随机生成，重启即作废
	TicketSecret []byte
	// StateDir 非空时把房间状态落到这个目录，为空则整层退回纯内存
	//
	//	piik-rooms.sqlite   Piik 房间库：房主 token 摘要、观众 grant 摘要、准入策略，
	//	                    重启后房主与观众手里的凭证继续有效
	//	piik-bindings.json  ZViewer 房间到 Piik 房间码的映射
	StateDir string
	// Sfu 非空时启用内嵌 SFU，直连不可行时屏幕共享改走本机媒体端口；为空只做浏览器直连
	Sfu *SfuOptions
	// StunURLs 是自建 STUN 地址（stun:host:port），排在默认公共 STUN 之前下发
	StunURLs []string
	Logger   *slog.Logger
}

// SfuOptions 是内嵌 SFU 的媒体面与容量
//
// 媒体端口不在这里创建：Settings 由调用方从 share/sfu.Engine 取，
// 语音与共享因此共用同一对 UDP/TCP listener
type SfuOptions struct {
	// Settings 每次返回一份 ICE 配置快照，其中的 UDP mux 归调用方所有，SFU 只读不关
	Settings func() webrtc.SettingEngine
	// IngressCapacity 是进程级同时发布数（每房至多一份共享），EgressCapacity 是同时订阅数，
	// 为零时取默认值
	IngressCapacity int
	EgressCapacity  int
	// Only 为 true 时不再下发浏览器直连候选，全部共享流量经本机转发
	Only bool
}

// 默认容量按 32 个房间同时开播、每房 16 个观众估：Ingress 只数房间，
// Egress 数订阅边，20 人房（1 房主 + 19 观众）也不会顶到上限
const (
	defaultSfuIngressCapacity = 32
	defaultSfuEgressCapacity  = 512
)

// Bridge 持有 Piik 信令服务器与 ZViewer 房间的映射
type Bridge struct {
	signal *signal.Server
	ice    protocol.IceConfig

	allowAll bool
	allowed  map[string]struct{}

	secret []byte
	logger *slog.Logger

	// persist 为空表示不落盘，非空时每次映射变化都整份重写
	persist *bindingFile

	// loopback 是进程内信令客户端（WHIP 虚拟房主/引导订阅）专用的回环 HTTP 服务，
	// 只监听 127.0.0.1 的随机端口，复用同一套 Origin 与站点通行证校验
	loopback       *http.Server
	loopbackOrigin string

	mu     sync.Mutex
	rooms  map[string]binding
	closed bool
}

type binding struct {
	roomID string
	token  string
	grant  string
}

// New 构造桥接层并启动 Piik 心跳，返回后即可挂载 Handler
func New(options Options) (*Bridge, error) {
	logger := options.Logger
	if logger == nil {
		logger = slog.Default()
	}
	maxRooms := options.MaxRooms
	if maxRooms <= 0 {
		maxRooms = defaultMaxRooms
	}
	maxViewers := options.MaxViewersPerRoom
	if maxViewers <= 0 {
		maxViewers = defaultMaxViewersPerRoom
	}
	emptyTimeout := options.RoomEmptyTimeout
	if emptyTimeout <= 0 {
		emptyTimeout = defaultRoomEmptyTimeout
	}
	ice := options.ICE
	if len(ice.IceServers) == 0 {
		ice = iceConfigFor(options.StunURLs)
	}
	publicBase := options.PublicBaseURL
	if publicBase == nil {
		publicBase = &url.URL{Scheme: "http", Host: "localhost"}
	}

	// Piik 自己的房间库：配了 StateDir 就开一份 SQLite，否则纯内存
	//
	// 不放进 ZViewer 主库：Piik 的库有自己的 application_id 与恰好一张表的
	// 严格校验，与 TypeORM 的表契约冲突
	var database *room.Database
	var stateDir string
	if options.StateDir != "" {
		stateDir = filepath.Clean(options.StateDir)
		if err := os.MkdirAll(stateDir, 0o700); err != nil {
			return nil, fmt.Errorf("Piik 房间库目录不可用（%s）: %w", stateDir, err)
		}
		opened, err := room.NewDatabase(filepath.Join(stateDir, roomDatabaseName))
		if err != nil {
			return nil, err
		}
		database = opened
	}
	store, err := room.New(room.Options{
		MaxRooms:          maxRooms,
		MaxViewersPerRoom: maxViewers,
		Database:          database,
	})
	if err != nil {
		if database != nil {
			_ = database.Close()
		}
		return nil, err
	}
	// Initialize 必须在任何 Store 调用之前：建表、抢文件独占锁、把上次的
	// 房间权威读回内存；带着空库起来会让已发出的凭证静默失效
	if err := store.Initialize(); err != nil {
		_ = store.Close()
		return nil, fmt.Errorf("Piik 房间库打开失败（%s）: %w",
			filepath.Join(stateDir, roomDatabaseName), err)
	}

	b := &Bridge{
		ice:      ice,
		allowAll: options.AllowAllOrigins,
		allowed:  make(map[string]struct{}, len(options.AllowedOrigins)),
		secret:   options.TicketSecret,
		logger:   logger,
		rooms:    map[string]binding{},
	}
	for _, origin := range options.AllowedOrigins {
		if origin != "" {
			b.allowed[origin] = struct{}{}
		}
	}
	if len(b.secret) == 0 {
		secret := make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			_ = store.Close()
			return nil, err
		}
		b.secret = secret
	}

	// 内嵌 SFU：媒体端口由调用方的 Engine 提供，这里只装配容量与事件回路
	//
	// 事件必须在 Server 存在之后才能回调，所以用 atomic 指针承接；
	// Media 在 signal.New 之前就已构造，但那时没有 PeerConnection，不会来事件
	var (
		sfuFallback *signal.SfuFallback
		sfuOnly     bool
		sfuServer   atomic.Pointer[signal.Server]
	)
	if sfuOptions := options.Sfu; sfuOptions != nil && sfuOptions.Settings != nil {
		ingress, egress := sfuOptions.IngressCapacity, sfuOptions.EgressCapacity
		if ingress <= 0 {
			ingress = defaultSfuIngressCapacity
		}
		if egress <= 0 {
			egress = defaultSfuEgressCapacity
		}
		media := sfu.NewMedia(sfu.MediaOptions{
			Settings: sfuOptions.Settings,
			Events: func(event sfu.MediaEvent) {
				logRelayEvent(logger, event)
				if server := sfuServer.Load(); server != nil {
					server.HandleSfuMediaEvent(event)
				}
			},
		})
		sfuFallback = &signal.SfuFallback{
			Media:     media,
			Admission: sfu.NewAdmission(sfu.AdmissionOptions{IngressCapacity: ingress, EgressCapacity: egress}),
		}
		sfuOnly = sfuOptions.Only
		logger.Info("[piik] 内嵌 SFU 已启用",
			"only", sfuOnly, "ingress", ingress, "egress", egress)
	}

	// Piik 的 Origin 允许表只认启动期的固定集合，见 origins.go；
	// 真正的判定在本层，交给它的是规范化后的同一个来源
	signaling, err := signal.New(signal.Options{
		Store: store,
		// 端点拷贝预算取协议上限 3：route.effectiveCapacity 会 clamp 到
		// MaxEndpointMediaCopyCapacity，更小的值会让树变矮（默认 2 时 20 人房铺不满）；
		// 每个中间节点还要占一条上游边，3 下游加 1 上游仍在浏览器稳定范围内
		EndpointMediaCopyCapacity: protocol.MaxEndpointMediaCopyCapacity,
		SfuFallback:               sfuFallback,
		SfuOnly:                   sfuOnly,
		Ice:                       ice,
		AllowedOrigins:            map[string]struct{}{canonicalOrigin: {}},
		SiteAccessAtUpgrade: func(request *http.Request) bool {
			return b.siteAccess(request)
		},
		PublicBaseURL:      publicBase,
		RoomEmptyTimeoutMs: emptyTimeout.Milliseconds(),
		Logger:             logger,
	})
	if err != nil {
		_ = store.Close()
		return nil, err
	}
	b.signal = signaling
	// 事件回路收尾：Server 持有媒体面的准入与路由，Media 只负责物理 PeerConnection
	if sfuFallback != nil {
		sfuServer.Store(signaling)
	}

	// 映射最后加载，校验 Piik 房间是否存在要用信令层的 store
	if stateDir != "" {
		b.restoreBindings(stateDir)
	}
	if err := b.startLoopback(); err != nil {
		_ = store.Close()
		return nil, err
	}
	return b, nil
}

// startLoopback 在 127.0.0.1 起一个仅供进程内客户端使用的 /signal 入口
//
// 进程内客户端（WHIP 虚拟房主与引导订阅）走完整的 WebSocket 协议，与浏览器完全同路径，
// 因此需要真实的 Socket 与 Origin；回环端口随机且不对外暴露，不增加部署端口
func (b *Bridge) startLoopback() error {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("piik 进程内信令入口监听失败: %w", err)
	}
	server := &http.Server{Handler: b.Handler()}
	b.loopback = server
	b.loopbackOrigin = "http://" + listener.Addr().String()
	go func() { _ = server.Serve(listener) }()
	return nil
}

// LoopbackOrigin 返回进程内信令连接的 Origin（如 http://127.0.0.1:45678）
func (b *Bridge) LoopbackOrigin() string {
	return b.loopbackOrigin
}

// SetRoomSfuOnly 按 ZViewer 房间强制 SFU 路由；WHIP 虚拟房主没有 P2P 端，
// 观众必须直接走服务器中转，否则会先白等一轮直连超时
func (b *Bridge) SetRoomSfuOnly(zviewerRoomID string, only bool) error {
	b.mu.Lock()
	current, ok := b.rooms[zviewerRoomID]
	b.mu.Unlock()
	if !ok {
		return ErrNoRoom
	}
	b.signal.SetRoomForcedSfu(current.roomID, only)
	return nil
}

// logRelayEvent 把内嵌 SFU 的建连过程写进普通日志
//
// 不依赖 PIIK_DEBUG：出问题时用户手里只有这份日志，
// 「没切到中继」是路由分配问题，「切了但连不上」是媒体端口从公网不可达
func logRelayEvent(logger *slog.Logger, event sfu.MediaEvent) {
	if logger == nil || event.State == webrtc.PeerConnectionStateUnknown {
		// 候选收集时 State 为零值，逐条打会把日志淹掉
		return
	}
	role := "观众"
	if event.ViewerPeerID == "" {
		role = "房主"
	}
	attributes := []any{
		"role", role,
		"peer", relayPeer(event),
		"connection", relayConnectionID(event.ConnectionID),
	}
	switch event.State {
	case webrtc.PeerConnectionStateConnecting:
		logger.Info("[relay] 开始走服务器中转", attributes...)
	case webrtc.PeerConnectionStateConnected:
		logger.Info("[relay] 中转已连通", attributes...)
	case webrtc.PeerConnectionStateFailed:
		logger.Warn("[relay] 中转连接失败：媒体端口可能从公网不可达（检查 SHARE_MEDIA_PUBLIC_IP / SHARE_MEDIA_PUBLIC_PORT 与端口映射）", attributes...)
	case webrtc.PeerConnectionStateDisconnected:
		logger.Warn("[relay] 中转连接中断", attributes...)
	}
}

// relayPeer 返回日志里的对端标识，房主推流没有 peerID，用固定串
func relayPeer(event sfu.MediaEvent) string {
	if event.ViewerPeerID == "" {
		return "host"
	}
	return event.ViewerPeerID
}

// relayConnectionID 截短连接 ID，完整值是 32 位十六进制，日志里只用来配对
func relayConnectionID(id string) string {
	if len(id) <= 8 {
		return id
	}
	return id[:8]
}

// restoreBindings 读回房间映射，并丢掉 Piik 侧已不存在的条目
//
// 空房回收会删房间行但不会缩小映射文件，死条目会一直占着房间码，
// 9000 个码经不起几次重启
func (b *Bridge) restoreBindings(stateDir string) {
	path := filepath.Join(stateDir, bindingFileName)
	file, rooms, err := openBindingFile(path)
	if err != nil {
		// 内容坏了可以接着写（file 非 nil），读不动就退回纯内存：
		// 本次运行照常可用，只是重启后要重新开播
		b.logger.Warn("[piik] 房间映射读取失败", "path", path, "error", err)
		if file == nil {
			return
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.persist = file
	for roomID, current := range rooms {
		if !b.signal.RoomAuthorityValid(current.roomID, current.token) {
			continue
		}
		b.rooms[roomID] = current
	}
	if len(b.rooms) != len(rooms) {
		b.logger.Info("[piik] 已丢弃房间已不存在的映射",
			"kept", len(b.rooms), "dropped", len(rooms)-len(b.rooms))
		b.saveBindings()
	}
}

// saveBindings 把当前映射整份落盘，调用方必须持有 b.mu
//
// 落盘失败只记日志，内存里的映射仍然正确，最坏是重启后这个房间要重新开一次
func (b *Bridge) saveBindings() {
	if b.persist == nil {
		return
	}
	if err := b.persist.save(b.rooms); err != nil {
		b.logger.Warn("[piik] 房间映射落盘失败",
			"path", b.persist.path, "error", err)
	}
}

// ICE 返回下发给浏览器的 ICE 配置
func (b *Bridge) ICE() protocol.IceConfig {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.ice
}

// SetStunURLs 更新自建 STUN 地址，公网 IP 变化时调用
//
// 每次 API 请求都通过 ICE 重新读取，改完立即对新会话生效；
// 已在协商中的连接不受影响
func (b *Bridge) SetStunURLs(urls []string) {
	ice := iceConfigFor(urls)
	b.mu.Lock()
	b.ice = ice
	b.mu.Unlock()
}

// Host 返回该 ZViewer 房间的房主凭证，没有房间时新建一个
//
// 旧映射先校验：Piik 的空房回收不通知外部，缓存的 token 可能已作废，
// 此时换新房间码，避免房主在 WS 上撞 INVALID_TOKEN
func (b *Bridge) Host(zviewerRoomID string) (Credentials, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return Credentials{}, ErrClosed
	}
	if current, ok := b.rooms[zviewerRoomID]; ok {
		if b.signal.RoomAuthorityValid(current.roomID, current.token) {
			return Credentials{RoomID: current.roomID, Role: protocol.RoleHost, Token: current.token}, nil
		}
		delete(b.rooms, zviewerRoomID)
		b.saveBindings()
	}
	created, err := b.signal.CreateRoom(protocol.CodeEntryPrivate, nil, "")
	if err != nil {
		return Credentials{}, err
	}
	b.rooms[zviewerRoomID] = binding{roomID: created.RoomID, token: created.HostToken, grant: created.ViewerGrant}
	b.saveBindings()
	return Credentials{RoomID: created.RoomID, Role: protocol.RoleHost, Token: created.HostToken}, nil
}

// Viewer 返回该 ZViewer 房间的观众凭证，房主没开播时返回 ErrNoRoom
func (b *Bridge) Viewer(zviewerRoomID string) (Credentials, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return Credentials{}, ErrClosed
	}
	current, ok := b.rooms[zviewerRoomID]
	if !ok {
		return Credentials{}, ErrNoRoom
	}
	if !b.signal.ViewerGrantValid(current.roomID, current.grant) {
		// 空房回收后 grant 一起失效，房间本身可能还在，只是没人开播
		delete(b.rooms, zviewerRoomID)
		b.saveBindings()
		return Credentials{}, ErrNoRoom
	}
	return Credentials{RoomID: current.roomID, Role: protocol.RoleViewer, Grant: current.grant}, nil
}

// Release 结束该 ZViewer 房间对应的 Piik 房间，已连接的会话会收到 room-closed
func (b *Bridge) Release(zviewerRoomID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return ErrClosed
	}
	current, ok := b.rooms[zviewerRoomID]
	if !ok {
		return nil
	}
	delete(b.rooms, zviewerRoomID)
	b.signal.SetRoomForcedSfu(current.roomID, false)
	b.saveBindings()
	if err := b.signal.EndRoom(current.roomID, current.token); err != nil &&
		!errors.Is(err, signal.ErrHostToken) {
		return err
	}
	return nil
}

// Close 停止信令：先给每个会话发 1012，再结束全部房间
//
// 结束后才关房间库：signal.Close 故意不删房间行（重启后的房主靠它接回原房间码），
// 但不显式关库时 Windows 的文件句柄会占到进程退出
func (b *Bridge) Close(ctx context.Context) error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.closed = true
	// 只清内存不落盘，磁盘上那份正是下次启动要用的
	b.rooms = map[string]binding{}
	b.mu.Unlock()
	if b.loopback != nil {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = b.loopback.Shutdown(shutdownCtx)
		cancel()
	}
	err := b.signal.Close(ctx)
	if storageErr := b.signal.CloseStorage(); storageErr != nil && err == nil {
		err = storageErr
	}
	return err
}

// DefaultICE 与前端 lib/iceServers.ts 保持同一组 STUN
//
// 服务端不能 import 前端模块，两边各写一份，改一处要改另一处
func DefaultICE() protocol.IceConfig {
	return iceConfigFor(nil)
}

// defaultStunURLs 是自建 STUN 不可达时的后备；前两个国内可达性更好，
// Google 的两个在国内基本连不上，留给海外与有代理的部署
var defaultStunURLs = []string{
	"stun:stun.miwifi.com:3478",
	"stun:stun.cdnbye.com:3478",
	"stun:stun.l.google.com:19302",
	"stun:stun1.l.google.com:19302",
}

// DefaultSTUNURLs 返回后备公共 STUN 列表的副本
//
// 装配层拿它提示自建 STUN 起不来，并在启动期探测媒体面的公网地址
func DefaultSTUNURLs() []string { return append([]string(nil), defaultStunURLs...) }

// iceConfigFor 把自建地址排在默认列表之前，并按 URL 去重
func iceConfigFor(extra []string) protocol.IceConfig {
	urls := make([]string, 0, len(extra)+len(defaultStunURLs))
	seen := make(map[string]struct{}, len(extra)+len(defaultStunURLs))
	for _, group := range [][]string{extra, defaultStunURLs} {
		for _, raw := range group {
			u := strings.TrimSpace(raw)
			if u == "" {
				continue
			}
			if _, duplicate := seen[u]; duplicate {
				continue
			}
			seen[u] = struct{}{}
			urls = append(urls, u)
		}
	}
	servers := make([]protocol.IceServer, 0, len(urls))
	for _, u := range urls {
		servers = append(servers, protocol.IceServer{URLs: protocol.IceServerURLList(u)})
	}
	return protocol.IceConfig{IceServers: servers}
}
