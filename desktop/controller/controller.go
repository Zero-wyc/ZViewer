package controller

// 控制台核心：desktop/lib/controller.cjs 的 Go 移植。
// 保留原有状态机、错误文案与就绪判定顺序，前端 UI 无需改动即可对接。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const FrpVersion = "0.71.1"

// frpcPath 返回实际可用的 frpc.exe。
//
// frpc 已改为按需下载的组件（见 components.go）：随包带的旧位置（壳启动时算出来的
// runtime/frpc.exe）优先，其次是从组件库解到运行包根目录的那一份。下载完成后
// 无需重启 GUI 即可直接连接，因为这里是每次用时现算的。
func (c *Controller) frpcPath() string {
	if c.frpc != "" && fileExists(c.frpc) {
		return c.frpc
	}
	if c.root != "" {
		return filepath.Join(c.root, frpSpec.installName())
	}
	return c.frpc
}

type Event struct {
	Time    string `json:"time"`
	At      string `json:"at"`
	Source  string `json:"source"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

type RuntimeFiles struct {
	Backend bool `json:"backend"`
	Cert    bool `json:"cert"`
	Web     bool `json:"web"`
}

type Snapshot struct {
	Config Config  `json:"config"`
	Active *Config `json:"active"`
	WebURL string  `json:"webUrl"`
	// WebURLs 是本机与局域网可用的网页端地址，界面地址栏据此切换；只监听回环时只有本机一条。
	WebURLs []string `json:"webUrls"`
	// EmbedURL 是控制台内嵌浏览器（WebView2）该加载的地址：
	// HTTPS 模式下是 127.0.0.1 的回环 HTTP 地址（免证书），其余情况等于 WebURL。
	EmbedURL string `json:"embedUrl"`
	Backend  string `json:"backend"`
	// BackendSource 说明后端归谁管：managed（控制台自己拉起）/ external（启动
	// 脚本、容器入口或用户手工拉起）。外部托管时界面要改文案，不能再把
	// 「停止」当成停一个子进程。
	BackendSource string `json:"backendSource"`
	// External 仅在外部托管时非空：PID、端口、来源与启动时刻。
	External *ExternalBackend `json:"external,omitempty"`
	// Container 为 true 时「停止」在界面上显示为「重启」：容器里停后端会连带
	// 结束 PID 1，restart policy 又把它拉回来，停不下来也停不干净。
	Container  bool         `json:"container"`
	Voice      string       `json:"voice"`
	Frp        string       `json:"frp"`
	Cli        CliSnapshot  `json:"cli"`
	Mesh       MeshStatus   `json:"mesh"`
	Tunnel     TunnelReport `json:"tunnel"`
	Update     UpdateReport `json:"update"`
	Pid        *int         `json:"pid"`
	VoicePid   *int         `json:"voicePid"`
	FrpPid     *int         `json:"frpPid"`
	TokenSaved bool         `json:"tokenSaved"`
	// MeshSecretSaved 只表示组网密钥有密文，界面据此显示「已保存，留空沿用」。
	MeshSecretSaved bool `json:"meshSecretSaved"`
	// EasyShareSecretSaved 表示写密钥可用（已内嵌）；EasyShare 是提取码分享的展示状态。
	EasyShareSecretSaved bool              `json:"easyShareSecretSaved"`
	EasyShare            EasyShareSnapshot `json:"easyShare"`
	Certificate          CertInfo          `json:"certificate"`
	Events               []Event           `json:"events"`
	Root                 string            `json:"root"`
	FrpcAvailable        bool              `json:"frpcAvailable"`
	Runtime              RuntimeFiles      `json:"runtime"`
	// Components 是可选组件的状态（cloudflared / easytier）：
	// 它们不再随运行包分发，界面按 available 决定显示「下载」还是「已就绪」。
	Components ComponentsReport `json:"components"`
	// QuickStart 是「小白启动」一键编排的进度与错误；具体隧道/组网状态仍看 Tunnel / Mesh。
	QuickStart QuickStartReport `json:"quickStart"`
}

type Options struct {
	Root           string
	StateDir       string
	Frpc           string
	CliExecutable  string
	HostExe        string
	Helper         string
	Version        string
	Cipher         Cipher
	OnUpdate       func()
	OnInitialAdmin func(InitialAdmin)

	// CrawlerRoot 是爬虫数据目录（config.json / data/rules 的家）。
	// 必须下发给后端：引擎在进程内，GUI 保存的 Key 与规则要落到同一个地方。
	CrawlerRoot string
}

type Controller struct {
	root    string
	dir     string
	frpc    string
	hostExe string
	helper  string
	version string

	store *Store
	certs *Certificates
	cli   *CliProxy
	mesh  *MeshManager
	// 自动组网与「小白启动」可能同时触发：入网串行化，默认参数生成也只允许一个并发。
	meshStartMu    sync.Mutex
	meshDefaultsMu sync.Mutex
	// meshPeerProbe 允许测试替换公共中继探测；为空时走真实 TCP 探测 ProbeMeshPeers。
	meshPeerProbe func([]string) []MeshPeerProbe
	// meshReselectMu 串行化「所选服务器连不上时重新自动选择」，meshReselectAt 记录上次
	// 重选时间用于冷却：避免同一故障期内反复探测、反复换 peers 进而频繁更换提取码。
	meshReselectMu sync.Mutex
	meshReselectAt time.Time
	// components 记录可选组件的下载进度（本体不随运行包分发）。
	components componentState

	// EasyShare 发布状态与串行锁（见 easyshare.go）：锁只保护发布过程与状态字段，
	// 不嵌套 c.mu，避免网络等待期间卡住快照。
	easySharePublishMu sync.Mutex
	easyShareStateMu   sync.RWMutex
	easyShareStatus    string
	easyShareErr       string
	easyShareLastAt    string
	easyShareRetryAt   time.Time

	// desktopToken 是每次启动随机生成的壳内管理令牌：注入后端环境，
	// 让 GUI 能调用 /api/crawler/* 管理接口（对应 Python 引擎的 admin_token）。
	desktopToken string
	// crawlerRoot 是壳解析出的爬虫数据目录，原样下发给后端，
	// 保证「GUI 写 config.json」与「引擎读 config.json」是同一份。
	crawlerRoot string

	mu         sync.RWMutex
	events     []Event
	redactions []string
	backend    *Proc
	frp        *Proc
	// external 是「不是本控制台拉起」的后端快照（读 .runtime.json 得来）。
	// 受 mu 保护，由 RefreshExternal 定期刷新。
	external *ExternalBackend
	// 语音不再有独立进程：媒体面跑在后端里，语音状态跟随后端状态。
	tunnel             *Proc
	backendState       string
	voiceState         string
	frpState           string
	tunnelState        string
	tunnelURL          string
	tunnelMessage      string
	tunnelErrorCode    string
	tunnelExe          string
	tunnelHealth       string
	tunnelLatencyMs    int64
	tunnelConnections  int
	tunnelRetries      int
	tunnelEdgeLocation string
	tunnelGeneration   uint64
	tunnelCancel       context.CancelFunc
	tunnelDone         chan struct{}
	tunnelLifecycleMu  sync.Mutex
	tunnelRefreshCount int
	active             *Config
	// embedPort 是本次启动时给「内嵌网页端」挑的回环 HTTP 端口（仅 HTTPS 模式），
	// 通过 LOOPBACK_HTTP_PORT 下发给后端；后端起不来就是 0，界面退回 HTTPS 地址。
	embedPort     int
	frpRegistered map[string]bool
	voiceKey      string
	voiceSecret   string

	ipv6Mu sync.Mutex
	ipv6   *IPv6Report
	ipv6At time.Time

	updateMu   sync.Mutex
	update     UpdateReport
	updateAt   time.Time
	updateBusy bool
	updateURL  string
	// updateFallbackURL 是反代不可用时的备用下载地址，为空表示没有备用。
	updateFallbackURL string

	operation int32
	// 小白启动一键编排状态（见 quickstart.go）。quickMu 只保护下面几个字段，
	// 不嵌套 c.mu，避免与快照/日志路径互相等待。
	quickMu       sync.Mutex
	quickGen      uint64
	quickActive   bool
	quickStopping bool
	quickStep     string
	quickMessage  string
	quickError    string
	quickCancel   context.CancelFunc
	quickDone     chan struct{}
	// 组件随包分发，正常安装里文件一定在；这个等待只兜「用户删了它、又从网页端补回」。

	onUpdate       func()
	onInitialAdmin func(InitialAdmin)

	// 日志推送合并用（见 scheduleEmit）。
	emitMu    sync.Mutex
	emitTimer *time.Timer
	emitAt    time.Time

	// EasyTier 提示同步（见 easytier_sync.go）：去重、错误限流与心跳只起一次。
	easytierSyncMu     sync.Mutex
	easytierLastBody   string
	easytierLastSentAt time.Time
	easytierErrorAt    time.Time
	easytierLoopOnce   sync.Once
}

func New(opts Options) (*Controller, error) {
	c := &Controller{
		root:           opts.Root,
		dir:            opts.StateDir,
		frpc:           opts.Frpc,
		hostExe:        opts.HostExe,
		helper:         opts.Helper,
		version:        opts.Version,
		crawlerRoot:    opts.CrawlerRoot,
		onUpdate:       opts.OnUpdate,
		onInitialAdmin: opts.OnInitialAdmin,
		events:         []Event{},
		backendState:   "stopped", voiceState: "stopped", frpState: "stopped", tunnelState: "stopped",
		frpRegistered: map[string]bool{},
		update:        UpdateReport{State: "idle", Current: opts.Version},
	}
	cipher := opts.Cipher
	if cipher == nil {
		cipher = Dpapi{}
	}
	store, err := NewStore(c.dir, c.root, cipher)
	if err != nil {
		return nil, err
	}
	c.store = store
	// 启动时把日志目录收回到 6MiB 预算内（滚动本身在 appendLogFile 里做）。
	pruneDesktopLogs(c.dir)
	key := make([]byte, 12)
	secret := make([]byte, 48)
	_, _ = rand.Read(key)
	_, _ = rand.Read(secret)
	c.voiceKey = hex.EncodeToString(key)
	c.voiceSecret = hex.EncodeToString(secret)
	// 壳内管理令牌：每次启动重新生成，只通过子进程环境传递。
	desktopToken := make([]byte, 32)
	_, _ = rand.Read(desktopToken)
	c.desktopToken = hex.EncodeToString(desktopToken)
	c.certs = NewCertificates(c.dir, c.log)
	c.cli = NewCliProxy(c.root, opts.CliExecutable, c.hostExe, c.kill, c.verifyCli, c.log, c.emit)
	c.mesh = NewMeshManager(c.root, filepath.Join(c.dir, "mesh"), c.hostExe, c.kill, c.log, c.meshChanged)
	c.log("桌面控制台已就绪；配置将在下次启动自动读取", "console", "INFO")
	return c, nil
}

func (c *Controller) Store() *Store               { return c.store }
func (c *Controller) Certificates() *Certificates { return c.certs }
func (c *Controller) Root() string                { return c.root }
func (c *Controller) Busy() bool                  { return atomic.LoadInt32(&c.operation) == 1 }

// Log 供宿主层记录捕获到的异常。
func (c *Controller) Log(message, source, level string) { c.log(message, source, level) }

func (c *Controller) emit() {
	if c.onUpdate != nil {
		c.onUpdate()
	}
}

// 日志触发的界面推送间隔：每次 emit 都要把整个快照（含全部事件）序列化后推给
// WebView 与网页端 SSE，逐条推的话 5000 条日志下每秒要序列化几十兆 JSON。
// 合并到最多 5 次/秒，界面看不出差别；非日志的状态变化仍走 emit() 立即推。
const logEmitInterval = 200 * time.Millisecond

// scheduleEmit 合并日志推送：窗口内第一次记一次尾部定时器，保证最后一条也能到界面。
func (c *Controller) scheduleEmit() {
	c.emitMu.Lock()
	if c.emitTimer != nil {
		c.emitMu.Unlock()
		return
	}
	if wait := logEmitInterval - time.Since(c.emitAt); wait > 0 {
		c.emitTimer = time.AfterFunc(wait, func() {
			c.emitMu.Lock()
			c.emitTimer = nil
			c.emitAt = time.Now()
			c.emitMu.Unlock()
			c.emit()
		})
		c.emitMu.Unlock()
		return
	}
	c.emitAt = time.Now()
	c.emitMu.Unlock()
	c.emit()
}

var ansiPattern = regexp.MustCompile("\x1b\\[[0-9;]*m")
var secretPattern = regexp.MustCompile(`(?i)((?:token|secret|password|密码|authorization|cookie|SESSDATA|bili_jct)\s*[:=：]\s*)([^\r\n]+)`)
var secretEnvKeyPattern = regexp.MustCompile(`(?i)SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY`)

// appendRedaction 追加一个待脱敏值：太短的值替换会误伤正常日志，重复值不再追加。
func appendRedaction(list []string, value string) []string {
	if len([]rune(value)) < 4 {
		return list
	}
	for _, existing := range list {
		if existing == value {
			return list
		}
	}
	return append(list, value)
}

func (c *Controller) sanitize(text string) string {
	message := ansiPattern.ReplaceAllString(text, "")
	c.mu.RLock()
	redactions := append([]string(nil), c.redactions...)
	c.mu.RUnlock()
	for _, secret := range redactions {
		if len([]rune(secret)) >= 4 {
			message = strings.ReplaceAll(message, secret, "[已隐藏]")
		}
	}
	message = secretPattern.ReplaceAllString(message, "$1[已隐藏]")
	runes := []rune(message)
	if len(runes) > 4000 {
		message = string(runes[:4000])
	}
	return message
}

// maxEventEntries 是界面上「运行日志」保留的条数上限，超出的从尾部（最老的）丢弃。
// 每条都会随快照整体推给界面，5000 条约 1MB JSON；要再往上加得先改推送方式。
const maxEventEntries = 5000

func (c *Controller) log(message, source, level string) {
	text := c.sanitize(message)
	if strings.TrimSpace(text) == "" {
		return
	}
	now := time.Now()
	event := Event{
		Time:   now.Format("15:04:05"),
		At:     now.UTC().Format("2006-01-02T15:04:05.000Z"),
		Source: source, Level: level, Message: text,
	}
	c.mu.Lock()
	// 头插新的、尾部裁掉最老的。先 append 再 copy 整体右移，避免每行都重新分配
	// 一整块切片（5000 条约 400KB，高频日志下光分配就能把 GC 拖垮）；
	// 容量只会在第一次越界时长一次，之后一直复用。
	c.events = append(c.events, Event{})
	copy(c.events[1:], c.events[:len(c.events)-1])
	c.events[0] = event
	if len(c.events) > maxEventEntries {
		c.events = c.events[:maxEventEntries]
	}
	c.mu.Unlock()
	c.appendLogFile(event)
	// 日志是高频来源（后端访问日志每秒几十条），走合并推送而不是逐条 emit。
	c.scheduleEmit()
}

// 控制台日志上限：单文件 2MiB，滚动保留 2 个历史文件，
// 整个 logs 目录合计不超过 6MiB（desktop.log + .1 + .2）。
// 日志里既有后端 stdout（含访问日志）也有壳自身事件，长期运行必须封顶，
// 否则一台 7×24 开着的机器会被日志慢慢吃满磁盘。
const (
	maxDesktopLogBytes      = 2 << 20
	maxDesktopLogBackups    = 2
	maxDesktopLogTotalBytes = 6 << 20
)

func (c *Controller) appendLogFile(event Event) {
	logFile := filepath.Join(c.dir, "logs", "desktop.log")
	if err := os.MkdirAll(filepath.Dir(logFile), 0o700); err != nil {
		return
	}
	if info, err := os.Stat(logFile); err == nil && info.Size() > maxDesktopLogBytes {
		rotateDesktopLog(logFile)
	}
	raw, err := json.Marshal(event)
	if err != nil {
		return
	}
	file, err := os.OpenFile(logFile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer file.Close()
	_, _ = file.Write(append(raw, '\n'))
}

// rotateDesktopLog 滚动 desktop.log：desktop.log → .1 → .2，最老的删除。
// 旧版本用的是 desktop.log.previous 单个备份，这里顺手清掉，免得白占磁盘。
func rotateDesktopLog(path string) {
	_ = os.Remove(path + ".previous")
	_ = os.Remove(fmt.Sprintf("%s.%d", path, maxDesktopLogBackups))
	for i := maxDesktopLogBackups - 1; i >= 1; i-- {
		_ = os.Rename(fmt.Sprintf("%s.%d", path, i), fmt.Sprintf("%s.%d", path, i+1))
	}
	_ = os.Rename(path, path+".1")
}

// pruneDesktopLogs 在启动时把 logs 目录收回到预算内：
// 先删旧版本残留的 desktop.log.previous 与超额滚动文件（.3/.4…），
// 再从最老的备份开始删，直到总计不超过 maxDesktopLogTotalBytes。
// 运行期的滚动由 appendLogFile + rotateDesktopLog 负责，这里只兜「跨版本残留」
// 与「用户手动拷回来的旧日志」。
func pruneDesktopLogs(stateDir string) {
	logDir := filepath.Join(stateDir, "logs")
	_ = os.Remove(filepath.Join(logDir, "desktop.log.previous"))
	entries, err := os.ReadDir(logDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasPrefix(name, "desktop.log.") {
			continue
		}
		idx, convErr := strconv.Atoi(strings.TrimPrefix(name, "desktop.log."))
		if convErr != nil || idx <= maxDesktopLogBackups {
			continue
		}
		_ = os.Remove(filepath.Join(logDir, name))
	}
	for i := maxDesktopLogBackups; i >= 1; i-- {
		if desktopLogDirBytes(logDir) <= maxDesktopLogTotalBytes {
			return
		}
		_ = os.Remove(filepath.Join(logDir, fmt.Sprintf("desktop.log.%d", i)))
	}
}

// livekitRecordStart 判断一行是不是 LiveKit 新日志记录的开头。
// v1.13 的记录格式：2026-11-06T19:18:32.098+0800<TAB>ERROR<TAB>livekit<TAB>文件名:行号<TAB>正文。
// 用于把「一条记录 + 其后的栈帧」当成一个整体过滤，避免栈帧行被当成独立记录。
func livekitRecordStart(line string) bool {
	// 记录形如 2026-11-06T19:18:32.098+0800，栈帧行以 TAB 或 github.com/ 开头，
	// 长度与 "T" 位置都要一起校验，避免把普通日志行当成记录起点。
	if len(line) < 20 {
		return false
	}
	for i := 0; i < 4; i++ {
		if line[i] < '0' || line[i] > '9' {
			return false
		}
	}
	return line[4] == '-' && line[10] == 'T'
}

// desktopLogDirBytes 统计 logs 目录里 desktop.log 系列文件的总字节数。
func desktopLogDirBytes(logDir string) int64 {
	var total int64
	for i := 0; i <= maxDesktopLogBackups; i++ {
		name := "desktop.log"
		if i > 0 {
			name = fmt.Sprintf("desktop.log.%d", i)
		}
		if info, err := os.Stat(filepath.Join(logDir, name)); err == nil {
			total += info.Size()
		}
	}
	return total
}

func (c *Controller) Snapshot() Snapshot {
	c.mu.RLock()
	events := make([]Event, len(c.events))
	copy(events, c.events)
	backend, voice, frp := c.backendState, c.voiceState, c.frpState
	managed := c.backend
	external := c.external
	var active *Config
	if c.active != nil {
		clone := c.active.Clone()
		active = &clone
	}
	backendPid := processPid(managed)
	frpPid := processPid(c.frp)
	c.mu.RUnlock()

	// 外部托管：控制台手里没有子进程，但 .runtime.json 证明有个后端在跑。
	// 只有 managed 确实为空时才认外部，避免停止瞬间两边都显示运行。
	source := ""
	if managed != nil {
		source = "managed"
	}
	var externalOut *ExternalBackend
	if managed == nil && external != nil && external.Alive {
		backend = "running"
		source = "external"
		pid := external.PID
		backendPid = &pid
		clone := *external
		externalOut = &clone
	}

	config := c.store.Value
	if active != nil {
		config = *active
		// 组网配置独立于主服务进程，始终取最新保存值；否则自动组网刚写入的
		// 网络名、密钥与对端不会出现在界面和组网提示里。
		config.Mesh = c.store.Value.Mesh
	}
	// 公共中继候选来自内置列表，随快照下发，界面不用再单独请求一次。
	mesh := c.mesh.Snapshot()
	mesh.PublicPeers = MeshPublicPeers()
	// EasyTier 地址必须是虚拟局域网内能访问到主服务的地址：主服务运行中才下发，
	// 协议与端口取运行中的 active 配置，保证和 easytier-hint 一致。
	if backend == "running" {
		mesh.AccessURL = meshAccessURL(config, mesh)
	}
	out := Snapshot{
		Config: config, Active: active,
		WebURL: c.WebURL(), WebURLs: c.WebURLs(), EmbedURL: c.EmbedURL(), Backend: backend, Voice: voice, Frp: frp,
		BackendSource: source, External: externalOut, Container: isContainer(),
		Cli:  c.cli.Snapshot(),
		Mesh: mesh,
		Pid:  backendPid, FrpPid: frpPid,
		Tunnel:               c.tunnelReport(),
		QuickStart:           c.quickReport(),
		Update:               c.UpdateReport(),
		Components:           c.componentReport(),
		TokenSaved:           c.store.HasToken(),
		MeshSecretSaved:      c.store.HasMeshSecret(),
		EasyShareSecretSaved: embeddedEasyShareWriteSecret() != "",
		EasyShare:            c.EasyShareSnapshot(),
		Certificate:          c.certs.Inspect(),
		Events:               events,
		Root:                 c.root,
		FrpcAvailable:        fileExists(c.frpcPath()),
		Runtime: RuntimeFiles{
			Backend: fileExists(filepath.Join(c.root, backendExecutableName())),
			Cert:    true,
			Web:     fileExists(filepath.Join(c.root, "frontend", "dist", "index.html")),
		},
	}
	return out
}

func processPid(proc *Proc) *int {
	if proc == nil || proc.Exited() {
		return nil
	}
	pid := proc.Pid()
	return &pid
}

// DesktopToken 返回壳内管理令牌（GUI 转发爬虫管理接口时带在请求头里）。
func (c *Controller) DesktopToken() string { return c.desktopToken }

func (c *Controller) WebURL() string {
	c.mu.RLock()
	active := c.active
	c.mu.RUnlock()
	config := c.store.Value
	if active != nil {
		config = *active
	}
	scheme := "http"
	if config.Https {
		scheme = "https"
	}
	return fmt.Sprintf("%s://localhost:%d/", scheme, config.Port)
}

// WebURLs 返回控制台可直接内嵌的网页端地址：本机回环在前，其后是局域网 IPv4。
// 只监听 127.0.0.1 时不返回局域网地址，避免把实际访问不到的地址放进地址栏。
func (c *Controller) WebURLs() []string {
	c.mu.RLock()
	active := c.active
	c.mu.RUnlock()
	config := c.store.Value
	if active != nil {
		config = *active
	}
	scheme := "http"
	if config.Https {
		scheme = "https"
	}
	urls := []string{fmt.Sprintf("%s://localhost:%d/", scheme, config.Port)}
	if config.BindHost == "127.0.0.1" {
		return urls
	}
	for _, ip := range lanIPv4s() {
		urls = append(urls, fmt.Sprintf("%s://%s:%d/", scheme, ip.String(), config.Port))
	}
	return urls
}

// loopbackHTTPPort 返回本次启动给内嵌网页端挑的回环 HTTP 端口，0 表示没挑到。
func (c *Controller) loopbackHTTPPort() int {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.embedPort
}

// EmbedURL 返回控制台内嵌浏览器应加载的地址。
//
// HTTPS 模式下 WebView2 不认自签证书，只会显示一张灰底错误页（不像 Edge 那样
// 提供「继续访问」）。所以后端额外开了一个只绑 127.0.0.1 的纯 HTTP 监听，
// 内嵌页走它；http://127.0.0.1 属于浏览器的「潜在可信来源」= 安全上下文，
// 麦克风、屏幕共享权限都拿得到。端口没挑到（或非 HTTPS）时退回 WebURL。
func (c *Controller) EmbedURL() string {
	c.mu.RLock()
	active := c.active
	port := c.embedPort
	c.mu.RUnlock()
	config := c.store.Value
	if active != nil {
		config = *active
	}
	if config.Https && port > 0 {
		return fmt.Sprintf("http://127.0.0.1:%d/", port)
	}
	return c.WebURL()
}

func (c *Controller) ManagementURL() string { return c.WebURL() + "admin" }

// Save 保存前端提交的配置补丁。
func (c *Controller) Save(patch map[string]any, token *string) (Config, error) {
	config, err := c.store.Save(patch, token)
	if err != nil {
		return config, err
	}
	c.log("用户配置已保存，服务参数在下次启动或重启后生效", "console", "INFO")
	return config, nil
}

func (c *Controller) exclusive(task func() (any, error)) (any, error) {
	if !atomic.CompareAndSwapInt32(&c.operation, 0, 1) {
		return nil, errors.New("正在执行另一项服务操作，请稍后")
	}
	return c.withOperation(task)
}

// exclusiveWait 在 timeout 内等待 operation 槽位空闲后再执行任务。
// 供一键启动/停止这类需要串行等待前一项操作收尾的流程使用。
func (c *Controller) exclusiveWait(timeout time.Duration, task func() (any, error)) (any, error) {
	deadline := time.Now().Add(timeout)
	for {
		if atomic.CompareAndSwapInt32(&c.operation, 0, 1) {
			return c.withOperation(task)
		}
		if time.Now().After(deadline) {
			return nil, errors.New("正在执行另一项服务操作，请稍后")
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// withOperation 在已持有 operation 槽位的前提下执行任务，并统一收尾：
// 释放槽位、广播快照；启动中失败时回滚半启动的后端。
func (c *Controller) withOperation(task func() (any, error)) (any, error) {
	defer func() {
		atomic.StoreInt32(&c.operation, 0)
		c.emit()
	}()
	result, err := task()
	if err != nil {
		c.mu.RLock()
		starting := c.backendState == "starting"
		c.mu.RUnlock()
		if starting {
			if cleanup := c.stopBackend(); cleanup != nil {
				c.log(cleanup.Error(), "backend", "ERROR")
			}
			c.setBackendState("error")
		}
		return nil, err
	}
	return result, nil
}

func (c *Controller) setBackendState(state string) {
	c.mu.Lock()
	c.backendState = state
	c.mu.Unlock()
}

func (c *Controller) setVoiceState(state string) {
	c.mu.Lock()
	c.voiceState = state
	c.mu.Unlock()
}

func (c *Controller) setFrpState(state string) {
	c.mu.Lock()
	c.frpState = state
	c.mu.Unlock()
}

func (c *Controller) environment() ([]string, error) {
	values := EnvValues(c.root)
	envFile := filepath.Join(c.root, ".env")
	if !fileExists(envFile) {
		jwt1 := make([]byte, 48)
		jwt2 := make([]byte, 48)
		_, _ = rand.Read(jwt1)
		_, _ = rand.Read(jwt2)
		content := fmt.Sprintf("# Generated locally by ZViewer Desktop\nPORT=3333\nHOST=127.0.0.1\nNODE_ENV=production\nJWT_ACCESS_SECRET=%s\nJWT_REFRESH_SECRET=%s\n",
			hex.EncodeToString(jwt1), hex.EncodeToString(jwt2))
		if err := Atomic(envFile, content); err != nil {
			return nil, err
		}
		values = EnvValues(c.root)
	}
	config := c.store.Value
	paths := c.certs.Paths()

	// 壳内随机令牌、语音密钥与 .env / 父进程环境里的密钥值都必须在日志里隐藏。
	redactions := []string{}
	for _, secret := range []string{c.voiceKey, c.voiceSecret, c.desktopToken} {
		redactions = appendRedaction(redactions, secret)
	}
	for _, entry := range os.Environ() {
		if index := strings.Index(entry, "="); index > 0 {
			key, value := entry[:index], entry[index+1:]
			if secretEnvKeyPattern.MatchString(key) {
				redactions = appendRedaction(redactions, value)
			}
		}
	}
	for key, value := range values {
		if secretEnvKeyPattern.MatchString(key) {
			redactions = appendRedaction(redactions, value)
		}
	}
	c.mu.Lock()
	c.redactions = redactions
	c.mu.Unlock()

	env := map[string]string{}
	for _, entry := range os.Environ() {
		if index := strings.Index(entry, "="); index > 0 {
			env[entry[:index]] = entry[index+1:]
		}
	}
	for key, value := range values {
		env[key] = value
	}
	env["NODE_ENV"] = "production"
	env["PORT"] = strconv.Itoa(config.Port)
	env["HOST"] = config.BindHost
	env["HTTPS"] = strconv.FormatBool(config.Https)
	// 内嵌网页端走回环 HTTP：端口由壳挑好下发，后端据此额外开一个 127.0.0.1 监听。
	// 只有 HTTPS 模式才需要——HTTP 模式下网页端本来就是普通 HTTP。
	if config.Https {
		if port := c.loopbackHTTPPort(); port > 0 {
			env["LOOPBACK_HTTP_PORT"] = strconv.Itoa(port)
		}
	}
	env["RTMP_PORT"] = strconv.Itoa(config.RtmpPort)
	env["HTTP_FLV_PORT"] = strconv.Itoa(config.FlvPort)
	// 标记后端运行在桌面 GUI 壳内：网页管理端的「版本更新」会因此禁用，
	// 整包版本由 GUI 自己的更新链路维护（详见 backend services/desktop-runtime.ts）
	env["ZVIEWER_DESKTOP"] = "1"
	// 壳内管理令牌：后端只对带 X-Desktop-Token 且值相等的请求放行爬虫管理接口。
	env["ZVIEWER_DESKTOP_TOKEN"] = c.desktopToken
	// 独立评论窗口要由后端拉起同一个桌面壳，这里把壳自身路径下发过去。
	if exe, err := os.Executable(); err == nil {
		env["ZVIEWER_DESKTOP_EXE"] = exe
	}
	// 爬虫引擎跑在后端进程内，目录由壳决定：不下发就会各猜各的，
	// 表现为「GUI 里填了 LLM Key，搜片仍然报没配置」或规则列表永远为空。
	if c.crawlerRoot != "" {
		env["ZVIEWER_CRAWLER_ROOT"] = c.crawlerRoot
	}
	// 后端在没有 PROJECT_ROOT 时会「从工作目录向上找 frontend/ + backend-go/」推断项目根。
	// 运行包若被放在源码树里（例如开发机上的 .gui/runtime），就会一路向上误判到源码根，
	// 于是壳按 <runtime>/config/dev.sqlite 判断首次启动、后端却拿源码根的库执行 --init-db，
	// 结果「库里已有 17 张表」直接初始化失败。壳本来就以 c.root 作为运行包根，这里显式下发，
	// 保证两侧永远指向同一个库；.env 或父进程显式给的 PROJECT_ROOT 优先（开发态可留在源码树）。
	if strings.TrimSpace(env["PROJECT_ROOT"]) == "" {
		env["PROJECT_ROOT"] = c.root
	}
	// 语音与屏幕共享共用的媒体面：UDP 跟在网页端口上（沿用既有防火墙规则），
	// TCP 必须单开一个——3333/tcp 已经是网页本身。
	env["SHARE_MEDIA_PORT"] = strconv.Itoa(config.Port)
	env["SHARE_MEDIA_TCP_PORT"] = strconv.Itoa(config.MediaTCPPort)
	if config.Frp.AdvertiseIP != "" {
		env["SHARE_MEDIA_PUBLIC_IP"] = config.Frp.AdvertiseIP
	}
	if config.Https {
		env["SSL_CERT_PATH"] = paths.Cert
		env["SSL_KEY_PATH"] = paths.Key
	}
	out := make([]string, 0, len(env))
	for key, value := range env {
		out = append(out, key+"="+value)
	}
	return out, nil
}

func containsString(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

func (c *Controller) startBackend() (any, error) {
	c.mu.RLock()
	running := c.backend != nil
	c.mu.RUnlock()
	if running {
		return c.Snapshot(), nil
	}
	config := c.store.Value
	exe := filepath.Join(c.root, backendExecutableName())
	if !fileExists(exe) || !fileExists(filepath.Join(c.root, "frontend", "dist", "index.html")) {
		return nil, errors.New("缺少后端或网页运行文件")
	}
	for _, port := range []int{config.Port, config.RtmpPort, config.FlvPort, config.MediaTCPPort} {
		if err := portAvailable(port, config.BindHost); err != nil {
			return nil, err
		}
	}
	if err := udpAvailable(config.Port, config.BindHost); err != nil {
		return nil, err
	}
	if config.Https {
		if _, err := c.certs.Ensure(config.Domain, config.LanIP); err != nil {
			return nil, err
		}
		// 给内嵌网页端挑一个本机空闲端口（主端口 +1000 起，避开主端口/RTMP/FLV/语音）。
		// 挑不到就不下发，后端不开回环监听，界面退回 HTTPS 地址（可能要手动信任证书）。
		port := pickLoopbackHTTPPort(config.Port + 1000)
		c.mu.Lock()
		c.embedPort = port
		c.mu.Unlock()
		if port == 0 {
			c.log("未找到可用的本机回环端口，内嵌网页端仍使用 HTTPS 地址（可能提示证书不受信任）", "backend", "WARN")
		}
	}
	c.setBackendState("starting")
	c.setVoiceState("starting")
	c.emit()
	if isWindows() && !fileExists(c.hostExe) {
		return nil, errors.New("缺少进程监管组件 ZViewer.ProcessHost.exe")
	}
	env, err := c.environment()
	if err != nil {
		return nil, err
	}
	if err := c.ensureDatabase(exe, env); err != nil {
		return nil, err
	}
	proc, err := startProcess(c.hostExe, exe, nil, env, c.root, func(line string) {
		c.log(line, "backend", classifyLevel(line))
	})
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.backend = proc
	active := config.Clone()
	c.active = &active
	c.mu.Unlock()

	go func() {
		code := proc.Wait()
		c.mu.Lock()
		if c.backend != proc {
			c.mu.Unlock()
			return
		}
		intentional := c.backendState == "stopping"
		c.backend = nil
		c.active = nil
		if intentional {
			c.backendState = "stopped"
		} else {
			c.backendState = "error"
		}
		c.mu.Unlock()
		level := "INFO"
		if !intentional {
			level = "ERROR"
		}
		c.log(fmt.Sprintf("后端进程已退出（%d）", code), "backend", level)
		c.stopFrpSafely()
		if !intentional {
			c.stopTunnelForOriginFailure()
			if _, err := c.cli.Stop(); err != nil {
				c.log(err.Error(), "cli", "ERROR")
			}
		}
		c.emit()
	}()

	deadline := time.Now().Add(45 * time.Second)
	verification := ""
	for time.Now().Before(deadline) {
		c.mu.RLock()
		current := c.backend
		c.mu.RUnlock()
		if current != proc || proc.Exited() {
			return nil, fmt.Errorf("后端启动后提前退出（退出码 %d），请查看运行日志", proc.Wait())
		}
		probeCA := ""
		if config.Https {
			probeCA = c.certs.Paths().CA
		}
		if probeBackend(config.Port, config.Https, probeCA) {
			if isWindows() {
				// 后端可能先回 /health 再由 WMI 补上进程树，归属校验在窗口内重试。
				inspected, err := c.inspect(proc.Pid(), config.Port, c.hostExe, 0, 0)
				if err == nil && !inspected.owns(inspected.Owner) {
					err = errors.New("监听端口不属于 GUI 启动的进程树")
				}
				if err != nil {
					verification = err.Error()
					time.Sleep(300 * time.Millisecond)
					continue
				}
			}
			c.setBackendState("running")
			// 语音媒体面跑在后端进程内：后端就绪即语音就绪。
			c.setVoiceState("running")
			scheme := "http"
			if config.Https {
				scheme = "https"
			}
			c.log(fmt.Sprintf("服务已就绪：%s://localhost:%d，PID %d", scheme, config.Port, proc.Pid()), "backend", "INFO")
			// 后端刚起来时内存里还没有 EasyTier 提示，补报一次当前组网状态
			go c.syncEasytierHint()
			if config.Cli.AutoStart {
				if _, err := c.cli.Start(config.Cli.Port); err != nil {
					c.log("高画质代理启动失败："+err.Error(), "cli", "ERROR")
				}
			}
			return c.Snapshot(), nil
		}
		time.Sleep(350 * time.Millisecond)
	}
	c.mu.RLock()
	stillRunning := c.backend == proc
	c.mu.RUnlock()
	if stillRunning {
		_ = c.stopBackend()
	}
	c.setBackendState("error")
	if verification != "" {
		return nil, fmt.Errorf("后端未在 45 秒内通过健康检查（%s），请查看运行日志", verification)
	}
	return nil, errors.New("后端未在 45 秒内通过健康检查，请查看运行日志")
}

func (c *Controller) stopBackend() error {
	if err := c.stopFrp(); err != nil {
		c.log(err.Error(), "frp", "ERROR")
	}
	if err := c.stopTunnel(); err != nil {
		c.log(err.Error(), "tunnel", "ERROR")
	}
	if _, err := c.cli.Stop(); err != nil {
		c.log(err.Error(), "cli", "ERROR")
	}
	c.mu.RLock()
	proc := c.backend
	c.mu.RUnlock()
	if proc == nil {
		c.setBackendState("stopped")
		c.setVoiceState("stopped")
		return nil
	}
	c.setBackendState("stopping")
	c.emit()
	target := c.hostExe
	if !isWindows() {
		target = filepath.Join(c.root, backendExecutableName())
	}
	if err := c.kill(proc, target); err != nil {
		return err
	}
	c.setBackendState("stopped")
	c.setVoiceState("stopped")
	c.log("已停止本控制台启动的后端及其伴生进程", "backend", "INFO")
	return nil
}

func (c *Controller) Start() (any, error) {
	return c.exclusive(func() (any, error) {
		// 外部托管的后端已经在跑：再拉一个只会撞端口，把现有服务搞挂。
		// 让用户知道是谁在管，比丢一句「端口占用」有用。
		if ext := c.externalAlive(); ext != nil {
			return nil, fmt.Errorf("主服务已由%s启动（PID %d，端口 %d），无需重复启动",
				externalOriginLabel(ext.Origin), ext.PID, ext.Port)
		}
		return c.startBackend()
	})
}

func (c *Controller) Stop() (any, error) {
	return c.exclusive(func() (any, error) {
		if ext := c.externalAlive(); ext != nil {
			return c.stopExternal(ext)
		}
		if err := c.stopBackend(); err != nil {
			return nil, err
		}
		return c.Snapshot(), nil
	})
}

func (c *Controller) Restart() (any, error) {
	return c.exclusive(func() (any, error) {
		if ext := c.externalAlive(); ext != nil {
			// 容器里「重启」就是把请求转给入口脚本，控制器不参与拉起；
			// 裸机上先停外部进程，再由控制台接管（后续启停就都归它了）。
			if ext.Origin == "container" {
				return c.restartExternal(ext)
			}
			if _, err := c.stopExternal(ext); err != nil {
				return nil, err
			}
			return c.startBackend()
		}
		if err := c.stopBackend(); err != nil {
			return nil, err
		}
		return c.startBackend()
	})
}

func (c *Controller) EnableHTTPS(domain, ip string) (any, error) {
	if domain == "" {
		domain = "localhost"
	}
	return c.exclusive(func() (any, error) {
		c.mu.RLock()
		hasBackend := c.backend != nil
		state := c.backendState
		c.mu.RUnlock()
		if hasBackend && state != "running" {
			return nil, errors.New("请等待当前服务操作完成")
		}
		cert, err := c.certs.Ensure(domain, ip)
		if err != nil {
			return nil, err
		}
		// IPv6 只进证书 SAN，不覆盖局域网 IPv4 字段（hosts 导出与 FRP 提示都按 IPv4 展示）。
		patch := map[string]any{"https": true, "domain": domain}
		if !strings.Contains(ip, ":") {
			patch["lanIp"] = ip
		}
		if _, err := c.store.Save(patch, nil); err != nil {
			return nil, err
		}
		if hasBackend {
			if err := c.stopBackend(); err != nil {
				return nil, err
			}
		}
		if _, err := c.startBackend(); err != nil {
			return nil, err
		}
		return cert, nil
	})
}

// StartHTTP 改为 HTTP 启动并按新协议重启服务。
//
// 证书与信任都保留，只是不再以 HTTPS 提供页面；随时可以再点“签发并启用
// HTTPS”切回去（重复签发会复用同一本机 CA，已装的信任仍然有效）。
func (c *Controller) StartHTTP() (any, error) {
	return c.exclusive(func() (any, error) {
		c.mu.RLock()
		hasBackend := c.backend != nil
		state := c.backendState
		c.mu.RUnlock()
		if hasBackend && state != "running" {
			return nil, errors.New("请等待当前服务操作完成")
		}
		if _, err := c.store.Save(map[string]any{"https": false}, nil); err != nil {
			return nil, err
		}
		if hasBackend {
			if err := c.stopBackend(); err != nil {
				return nil, err
			}
		}
		if _, err := c.startBackend(); err != nil {
			return nil, err
		}
		c.log("已改为 HTTP 启动，证书保留，可随时切回 HTTPS", "cert", "INFO")
		return c.Snapshot(), nil
	})
}

// FrpConfig 生成 frpc.toml；桌面版只做客户端，服务端 frps 由用户自行在 VPS 上部署。
func (c *Controller) FrpConfig() string {
	config := c.store.Value
	f := config.Frp
	token := "auth.method = \"token\"\nauth.token = \"{{ .Envs.FRP_TOKEN }}\""
	proxy := func(name, kind string, local, remote int) string {
		return fmt.Sprintf("\n[[proxies]]\nname = \"zviewer-%s\"\ntype = \"%s\"\nlocalIP = \"127.0.0.1\"\nlocalPort = %d\nremotePort = %d\n",
			name, kind, local, remote)
	}
	host := f.Host
	if host == "" {
		host = "YOUR_VPS_IP"
	}
	quoted, _ := json.Marshal(host)
	text := fmt.Sprintf("serverAddr = %s\nserverPort = %d\n%s\ntransport.tls.enable = true\n", quoted, f.Port, token)
	text += proxy("backend", "tcp", config.Port, f.WebPort)
	if f.Voice {
		text += proxy("voice", "udp", config.Port, f.VoicePort)
	}
	if f.Rtmp {
		text += proxy("rtmp", "tcp", config.RtmpPort, f.RtmpPort)
	}
	if f.Tcp {
		text += proxy("voice-tcp", "tcp", config.MediaTCPPort, f.TcpPort)
	}
	return text
}

func (c *Controller) StartFrp() (any, error) {
	return c.exclusive(func() (any, error) {
		c.mu.RLock()
		frpProc := c.frp
		frpState := c.frpState
		backendState := c.backendState
		c.mu.RUnlock()
		if frpProc != nil && frpState != "error" {
			return c.Snapshot(), nil
		}
		if frpProc != nil {
			if err := c.stopFrp(); err != nil {
				return nil, err
			}
		}
		if backendState != "running" {
			return nil, errors.New("请先启动本地服务")
		}
		config, err := Validate(c.store.Value.Map())
		if err != nil {
			return nil, err
		}
		c.mu.RLock()
		active := c.active
		c.mu.RUnlock()
		if active == nil {
			return nil, errors.New("请先启动本地服务")
		}
		// 自定义配置里可能映射任意本机端口，无法与运行中的服务端口比对，跳过这项检查。
		custom := config.Frp.Mode == "config"
		if !custom && (active.Port != config.Port || active.RtmpPort != config.RtmpPort ||
			active.MediaTCPPort != config.MediaTCPPort ||
			active.Frp.AdvertiseIP != config.Frp.AdvertiseIP) {
			return nil, errors.New("服务端口或语音公布地址已修改，请先重启本地服务再连接 FRP")
		}
		if !custom && config.Frp.Host == "" {
			return nil, errors.New("请先保存 VPS 地址")
		}
		if !fileExists(c.frpcPath()) {
			return nil, errors.New("frpc 组件尚未下载，请先点「下载 frpc 组件」")
		}
		file := filepath.Join(c.dir, "frp", "frpc.toml")
		content := ""
		expected := 0
		if custom {
			file = c.FrpCustomPath()
			raw, readErr := os.ReadFile(file)
			if readErr != nil {
				return nil, errors.New("请先粘贴或导入 frpc 配置文件")
			}
			content = string(raw)
			if strings.TrimSpace(content) == "" {
				return nil, errors.New("frpc 配置文件内容为空，请粘贴或导入后再连接")
			}
			if len(content) > MaxFrpConfigBytes {
				return nil, errors.New("配置文件不能超过 256 KB")
			}
			expected = countFrpProxies(content, c.FrpConfigFormat())
			if expected < 1 {
				expected = 1
			}
		}
		token, err := c.store.Token()
		if err != nil {
			return nil, err
		}
		// 表单模式固定用环境变量注入密钥；自定义配置只有在引用占位符时才必须填。
		if token == "" && (custom && strings.Contains(content, "FRP_TOKEN") || !custom) {
			return nil, errors.New("请填写并保存 FRP 密钥")
		}
		if token != "" {
			c.mu.Lock()
			c.redactions = appendRedaction(c.redactions, token)
			c.mu.Unlock()
		}
		if err := c.checkFrpVersion(); err != nil {
			return nil, err
		}
		if !custom {
			if err := Atomic(file, c.FrpConfig()); err != nil {
				return nil, err
			}
			expected = 1
			if config.Frp.Voice {
				expected++
			}
			if config.Frp.Rtmp {
				expected++
			}
			if config.Frp.Tcp {
				expected++
			}
		}
		env := append([]string(nil), os.Environ()...)
		if token != "" {
			env = append(env, "FRP_TOKEN="+token)
		}
		verify := exec.Command(c.frpcPath(), "verify", "-c", file)
		verify.Env = env
		hideWindow(verify)
		if out, err := verify.CombinedOutput(); err != nil {
			return nil, fmt.Errorf("FRP 配置校验失败：%s", strings.TrimSpace(string(out)))
		}
		c.setFrpState("connecting")
		c.mu.Lock()
		c.frpRegistered = map[string]bool{}
		c.mu.Unlock()
		proc, err := startProcess("", c.frpcPath(), []string{"-c", file}, env, filepath.Dir(file), func(line string) {
			c.log(line, "frp", classifyLevel(line))
			c.handleFrpLine(line, expected)
		})
		if err != nil {
			c.setFrpState("error")
			return nil, err
		}
		c.mu.Lock()
		c.frp = proc
		c.mu.Unlock()
		go func() {
			code := proc.Wait()
			c.mu.Lock()
			if c.frp != proc {
				c.mu.Unlock()
				return
			}
			c.frp = nil
			if c.frpState == "stopping" {
				c.frpState = "stopped"
			} else {
				c.frpState = "error"
			}
			failed := c.frpState == "error"
			c.mu.Unlock()
			level := "INFO"
			if failed {
				level = "ERROR"
			}
			c.log(fmt.Sprintf("FRP 已退出（%d）", code), "frp", level)
			c.emit()
		}()
		if custom {
			c.log("FRP 配置校验通过，正在按自定义配置连接", "frp", "INFO")
		} else {
			c.log("FRP 配置校验通过，正在连接自建 VPS", "frp", "INFO")
		}
		return c.Snapshot(), nil
	})
}

// 代理名不一定带 zviewer- 前缀（自定义配置来自服务商），只认紧贴
// “start proxy success”的那个方括号，前面的日志级别标记不会被误匹配。
var frpSuccess = regexp.MustCompile(`\[([^\[\]]+)\]\s+start proxy success`)

func (c *Controller) handleFrpLine(line string, expected int) {
	if match := frpSuccess.FindStringSubmatch(line); match != nil {
		c.mu.Lock()
		c.frpRegistered[match[1]] = true
		size := len(c.frpRegistered)
		if size >= expected {
			c.frpState = "registered"
		}
		c.mu.Unlock()
		if size >= expected {
			c.log("FRP 代理已注册；外网访问仍需实际验收", "frp", "INFO")
		}
	}
	lower := strings.ToLower(line)
	if strings.Contains(lower, "login to server failed") || strings.Contains(lower, "connect to server error") || strings.Contains(lower, "start error") {
		c.setFrpState("error")
	}
	c.emit()
}

func (c *Controller) checkFrpVersion() error {
	cmd := exec.Command(c.frpcPath(), "--version")
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("无法读取 frpc 版本：%w", err)
	}
	version := strings.TrimSpace(string(out))
	version = strings.TrimPrefix(version, "v")
	if version != FrpVersion {
		return fmt.Errorf("需要 FRP %s", FrpVersion)
	}
	return nil
}

func (c *Controller) stopFrp() error {
	c.mu.RLock()
	proc := c.frp
	c.mu.RUnlock()
	if proc == nil {
		c.setFrpState("stopped")
		return nil
	}
	c.setFrpState("stopping")
	if err := c.kill(proc, c.frpcPath()); err != nil {
		c.setFrpState("error")
		return err
	}
	c.setFrpState("stopped")
	return nil
}

func (c *Controller) stopFrpSafely() {
	if err := c.stopFrp(); err != nil {
		c.log(err.Error(), "frp", "ERROR")
	}
}

func (c *Controller) StopFrp() error {
	err := c.stopFrp()
	c.emit()
	return err
}

func (c *Controller) StartCli() (any, error) {
	return c.exclusive(func() (any, error) {
		port := c.store.Value.Cli.Port
		if _, err := c.cli.Start(port); err != nil {
			return nil, err
		}
		return c.Snapshot(), nil
	})
}

func (c *Controller) StopCli() (any, error) {
	return c.exclusive(func() (any, error) {
		if _, err := c.cli.Stop(); err != nil {
			return nil, err
		}
		return c.Snapshot(), nil
	})
}

func (c *Controller) SaveCli(patch map[string]any) (Config, error) {
	user := c.store.Value.Cli.User
	if raw, exists := patch["user"]; exists {
		if text, ok := raw.(string); ok {
			user = text
		}
	}
	cli := map[string]any{"port": patch["port"], "autoStart": patch["autoStart"], "user": user}
	return c.Save(map[string]any{"cli": cli}, nil)
}

// CliSettingsURL 启动代理并返回内嵌设置页地址。
func (c *Controller) CliSettingsURL() (string, error) {
	if _, err := c.StartCli(); err != nil {
		return "", err
	}
	return c.cli.URL(c.WebURL(), c.store.Value.Cli.User, true)
}

func (c *Controller) verifyCli(pid, port int) error {
	inspected, err := c.inspect(pid, port, c.hostExe, 0, 0)
	if err != nil {
		return err
	}
	if !inspected.owns(inspected.Owner) {
		return errors.New("CLI 监听端口不属于 GUI 启动的进程树")
	}
	return nil
}

func (c *Controller) Shutdown() error {
	// 组网节点独立于主服务，单独收一次。
	if _, err := c.mesh.Stop(); err != nil {
		c.log("停止EasyTier 虚拟组网失败："+err.Error(), "mesh", "WARN")
	}
	// stopBackend 会一并回收 FRP、隧道与 CLI 进程。
	_, err := c.Stop()
	return err
}

// Export 生成导出文件内容；返回文件名与字节内容。
func (c *Controller) Export(kind string) (string, []byte, error) {
	config := c.store.Value
	switch kind {
	case "frpc":
		// 自定义配置导出的就是用户手上的那份文件，不做任何重写。
		if config.Frp.Mode == "config" {
			path := c.FrpCustomPath()
			raw, err := os.ReadFile(path)
			if err != nil {
				return "", nil, errors.New("尚未保存 FRP 配置文件")
			}
			return filepath.Base(path), raw, nil
		}
		return "frpc.toml", []byte(c.FrpConfig()), nil
	case "logs":
		c.mu.RLock()
		events := make([]Event, len(c.events))
		copy(events, c.events)
		c.mu.RUnlock()
		var builder strings.Builder
		for index := len(events) - 1; index >= 0; index-- {
			event := events[index]
			fmt.Fprintf(&builder, "%s %s [%s] %s\n", event.At, event.Level, event.Source, event.Message)
		}
		return "zviewer-desktop.log", []byte(builder.String()), nil
	case "ca":
		raw, err := os.ReadFile(c.certs.Paths().CA)
		if err != nil {
			return "", nil, errors.New("尚未签发本地 CA")
		}
		return "ZViewer-Local-CA.crt", raw, nil
	case "hosts":
		text := fmt.Sprintf("%s %s\n\n在访问设备 hosts 或内网 DNS 配置以上记录。修改 hosts 需要管理员权限。\nhttps://%s:%d/admin\n其他设备仅安装公开 CA 证书，禁止分享 CA 私钥。\n",
			config.LanIP, config.Domain, config.Domain, config.Port)
		return "zviewer-lan-domain.txt", []byte(text), nil
	}
	return "", nil, errors.New("不支持的导出类型")
}
