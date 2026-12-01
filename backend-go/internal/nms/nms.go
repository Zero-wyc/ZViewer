// Package nms 提供 OBS 推流模式依赖的媒体服务：RTMP 接收 + HTTP-FLV 分发
//
// 默认进程内自带（见 embedded.go）：RTMP 收在 RTMP_PORT（3334），HTTP-FLV 不单独监听，
// /live 校验票据后直接调用 ServeFLV 在同进程写出，三种交付形态都能开箱推流且不占额外端口
//
// 要用外部媒体服务（SRS / node-media-server / 自建集群）时设 NMS_HTTP_FLV_URL，
// 此时 /live 变回反向代理，可用性改用 TCP 探测（5s 缓存）
package nms

import (
	"context"
	"crypto/rand"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultRtmpPort 是 RTMP_PORT 的默认值，OBS 推流地址用
	DefaultRtmpPort = 3334
	// DefaultHTTPFLVPort 是外部模式未配 NMS_HTTP_FLV_URL 时的探测端口，内嵌模式不监听拉流端口
	DefaultHTTPFLVPort = 3335
	// DefaultOfflineGrace tolerates brief OBS restarts before marking the source offline.
	DefaultOfflineGrace = time.Minute

	// availabilityTTL 是可用性结果的缓存时长，刚启动的 NMS 最迟 5s 后才被认出来，
	// 换来的是不必每次事件都探测
	availabilityTTL = 5 * time.Second
	// probeTimeout 是 TCP 探测超时，本机回环连不上基本就是没起
	probeTimeout = 300 * time.Millisecond
)

// Config 是推流相关的静态配置（进程启动时解析一次）
type Config struct {
	// HTTPFLVBase 是外部模式的反代与探测上游，不带尾斜杠；
	// 内嵌模式下只用它做启动失败后的降级探测
	HTTPFLVBase string
	// RtmpPort 是 OBS 配置里推流地址的端口
	RtmpPort int
	// ServerHost 非空时覆盖按请求 Host 推导的主机名（对应 SERVER_HOST）
	ServerHost string
	// Disabled 对应 STREAM_PUSH_ENABLED=0，关闭时不探测、一律报告不可用
	Disabled bool
	// Embedded 为 true 时由本进程托管 RTMP + HTTP-FLV；
	// 配了 NMS_HTTP_FLV_URL 或 NMS_EMBEDDED=0 时转为外部模式
	Embedded bool
	// BindHost 是内嵌服务的监听地址（NMS_BIND，默认 0.0.0.0）
	BindHost string
	// OfflineGrace is the online grace after publisher stop or the last media packet.
	OfflineGrace time.Duration
}

// ConfigFromEnv 从环境变量读取配置：
//
//	RTMP_PORT         推流端口（默认 3334）
//	HTTP_FLV_PORT     外部模式的探测端口（默认 3335，仅在 NMS_HTTP_FLV_URL 缺省时生效）
//	NMS_HTTP_FLV_URL  显式上游（优先，指向外部媒体服务，此时不内嵌、/live 走反代）
//	NMS_EMBEDDED      0 = 即使没配 URL 也不内嵌（调试外部服务时用）
//	NMS_BIND          内嵌 RTMP 的监听地址（默认 0.0.0.0）
//	SERVER_HOST       推流地址里的主机名（缺省从请求 Host 推导）
//	STREAM_PUSH_OFFLINE_GRACE_SECONDS  OBS 断流宽限秒数，1~3600，默认 60
func ConfigFromEnv() Config {
	httpFlvPort := DefaultHTTPFLVPort
	if raw := strings.TrimSpace(os.Getenv("HTTP_FLV_PORT")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 && v <= 65535 {
			httpFlvPort = v
		}
	}
	explicitBase := strings.TrimSpace(os.Getenv("NMS_HTTP_FLV_URL"))
	base := explicitBase
	if base == "" {
		base = "http://127.0.0.1:" + strconv.Itoa(httpFlvPort)
	}
	embedded := explicitBase == ""
	if raw := strings.TrimSpace(os.Getenv("NMS_EMBEDDED")); raw == "0" {
		embedded = false
	}

	rtmpPort := DefaultRtmpPort
	if raw := strings.TrimSpace(os.Getenv("RTMP_PORT")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 && v <= 65535 {
			rtmpPort = v
		}
	}
	offlineGrace := DefaultOfflineGrace
	if raw := strings.TrimSpace(os.Getenv("STREAM_PUSH_OFFLINE_GRACE_SECONDS")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 && v <= 3600 {
			offlineGrace = time.Duration(v) * time.Second
		}
	}

	return Normalize(Config{
		HTTPFLVBase:  base,
		RtmpPort:     rtmpPort,
		ServerHost:   strings.TrimSpace(os.Getenv("SERVER_HOST")),
		Disabled:     os.Getenv("STREAM_PUSH_ENABLED") == "0",
		Embedded:     embedded,
		BindHost:     strings.TrimSpace(os.Getenv("NMS_BIND")),
		OfflineGrace: offlineGrace,
	})
}

// Normalize 补齐零值，避免手工构造的 Config 让下游拿到空端口、空地址
func Normalize(c Config) Config {
	c.HTTPFLVBase = strings.TrimRight(strings.TrimSpace(c.HTTPFLVBase), "/")
	if c.HTTPFLVBase == "" {
		c.HTTPFLVBase = "http://127.0.0.1:" + strconv.Itoa(DefaultHTTPFLVPort)
	}
	if c.RtmpPort <= 0 || c.RtmpPort > 65535 {
		c.RtmpPort = DefaultRtmpPort
	}
	if c.OfflineGrace <= 0 || c.OfflineGrace > time.Hour {
		c.OfflineGrace = DefaultOfflineGrace
	}
	return c
}

// RtmpServerURL 构造 OBS 里填的推流服务器地址，不含推流码
//
// SERVER_HOST 优先，否则取 Host 头去端口
func (c Config) RtmpServerURL(hostHeader string) string {
	host := c.ServerHost
	if host == "" {
		host = hostOnly(hostHeader)
	}
	return "rtmp://" + net.JoinHostPort(strings.Trim(host, "[]"), strconv.Itoa(c.RtmpPort)) + "/live"
}

// LiveUpstream 拼接 /live 拉流的上游地址（requestURI 含查询串）
func (c Config) LiveUpstream(requestURI string) string {
	return c.HTTPFLVBase + requestURI
}

// hostOnly 去掉 Host 头里的端口
//
// 用 SplitHostPort 并给 IPv6 补回方括号，按冒号切分会把 IPv6 切成坏地址
func hostOnly(hostHeader string) string {
	h := strings.TrimSpace(hostHeader)
	if h == "" {
		return "localhost"
	}
	host, _, err := net.SplitHostPort(h)
	if err != nil {
		// 没有端口（或本来就带方括号）：原样用
		return strings.TrimSuffix(strings.TrimPrefix(h, "["), "]")
	}
	host = strings.Trim(host, "[]")
	if strings.Contains(host, ":") {
		return "[" + host + "]"
	}
	return host
}

// 推流码字符集去掉了易混淆的 0 / O / I / l / 1，OBS 里手抄推流码时最容易看错
const streamKeyAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"

const StreamKeyLength = 8

// GenerateStreamKey 生成 8 位独立发布密钥，使用均匀的密码学随机数
func GenerateStreamKey() string {
	out := make([]byte, StreamKeyLength)
	limit := big.NewInt(int64(len(streamKeyAlphabet)))
	for i := range out {
		n, err := rand.Int(rand.Reader, limit)
		if err != nil {
			panic("无法生成安全推流密钥")
		}
		out[i] = streamKeyAlphabet[n.Int64()]
	}
	return string(out)
}

// Service 是推流服务的可用性探测器，并发安全
//
// 内嵌模式下同时持有媒体服务实例：Start 起监听，Close 收尾；外部模式只做探测
type Service struct {
	cfg Config

	// 便于单测替换时间来源与探测实现
	now     func() time.Time
	probe   func(ctx context.Context) error
	logf    func(string, ...any)
	mu      sync.Mutex
	checked time.Time
	value   bool
	has     bool
	// embedded 非空表示媒体服务由本进程托管（内嵌模式且启动成功）
	embedded         *embeddedServer
	authorizePublish func(context.Context, string) bool
	authorizeWatch   func(context.Context, string, string) bool
}

// New 构造探测器
func New(cfg Config) *Service {
	s := &Service{cfg: Normalize(cfg), now: time.Now}
	s.probe = s.tcpProbe
	s.logf = log.Printf
	return s
}

// SetLogger 替换日志输出（单测里静音用）
func (s *Service) SetLogger(logf func(string, ...any)) {
	if logf == nil {
		return
	}
	s.mu.Lock()
	s.logf = logf
	s.mu.Unlock()
}

// Start 在内嵌模式下启动 RTMP + HTTP-FLV 监听
//
// 启动失败（端口被占、无权限）不致命：调用方只记日志，服务降级为探测外部 NMS
func (s *Service) Start() error {
	s.mu.Lock()
	cfg := s.cfg
	logf := s.logf
	s.mu.Unlock()

	if cfg.Disabled || !cfg.Embedded {
		return nil
	}

	srv := newEmbeddedServer(cfg, logf)
	srv.publishAllowed = s.publishAllowed
	srv.watchAllowed = s.watchAllowed
	if err := srv.start(); err != nil {
		logf("[nms] 内置媒体服务启动失败（%v），改为探测外部媒体服务 %s", err, cfg.HTTPFLVBase)
		s.mu.Lock()
		s.cfg.Embedded = false
		s.mu.Unlock()
		return err
	}

	s.mu.Lock()
	s.embedded = srv
	s.mu.Unlock()
	return nil
}

// ServeFLV 在内嵌模式下把 HTTP-FLV 直接写进 w，返回 true 表示本次请求已由
// 进程内媒体服务处理，包括权限不符、无推流等错误响应
//
// 返回 false 时调用方回退到反代 HTTPFLVBase；内嵌模式不必先探活，hub 就在内存里
func (s *Service) ServeFLV(w http.ResponseWriter, r *http.Request) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	srv := s.embedded
	ok := !s.cfg.Disabled && s.cfg.Embedded
	s.mu.Unlock()
	if !ok || srv == nil || !srv.isReady() {
		return false
	}
	srv.ServeFLV(w, r)
	return true
}

// Close 停止内嵌媒体服务（优雅退出时调用）
func (s *Service) Close(ctx context.Context) error {
	s.mu.Lock()
	srv := s.embedded
	s.embedded = nil
	logf := s.logf
	s.mu.Unlock()

	if srv == nil {
		return nil
	}
	if len(srv.hub.streamKeys()) > 0 {
		logf("[nms] 关闭时仍有 %d 路推流在推", len(srv.hub.streamKeys()))
	}
	return srv.close(ctx)
}

// Config 返回归一化后的配置（api 层用它拼推流地址与拉流上游）
func (s *Service) Config() Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg
}

// Available 报告推流服务是否可用（内嵌模式看监听是否就绪；外部模式带 TTL 缓存）
func (s *Service) Available() bool {
	s.mu.Lock()
	if s.cfg.Disabled {
		s.mu.Unlock()
		return false
	}
	if s.cfg.Embedded {
		srv := s.embedded
		s.mu.Unlock()
		return srv != nil && srv.isReady()
	}

	now := s.now()
	if s.has && now.Sub(s.checked) < availabilityTTL {
		value := s.value
		s.mu.Unlock()
		return value
	}
	s.mu.Unlock()

	// 探测不放锁：TCP 拨号最长 300ms，不能让并发请求排队
	ok := s.probe(context.Background()) == nil

	s.mu.Lock()
	s.value = ok
	s.checked = now
	s.has = true
	s.mu.Unlock()
	return ok
}

// TracksPublishing reports whether this service supports authoritative per-stream
// presence, regardless of whether any stream is active.
func (s *Service) TracksPublishing() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg.Embedded && !s.cfg.Disabled
}

// IsPublishing reports embedded source presence, including the offline grace after a
// recent publisher stops. Nonempty audio/video packets refresh an active source,
// metadata does not, and authorization is still required. External media services
// expose no trusted per-stream state.
func (s *Service) IsPublishing(streamKey string) bool {
	if s == nil || streamKey == "" {
		return false
	}
	s.mu.Lock()
	srv := s.embedded
	enabled := !s.cfg.Disabled && s.cfg.Embedded
	s.mu.Unlock()
	if !enabled || srv == nil || !srv.isReady() || !srv.hub.isPublishing(streamKey) {
		return false
	}
	return s.publishAllowed(context.Background(), streamKey)
}

// StopPublishing 强制断开某路推流的发布端，切换房间模式或子模式时用
//
// 直接关掉 RTMP 连接，OBS 会自行显示推流已停止，FLV 订阅随 hub.stop 结束；
// 只有内嵌媒体服务能踢人，外部 NMS 返回 false
func (s *Service) StopPublishing(streamKey string) bool {
	if s == nil || streamKey == "" {
		return false
	}
	s.mu.Lock()
	srv := s.embedded
	enabled := !s.cfg.Disabled && s.cfg.Embedded
	s.mu.Unlock()
	if !enabled || srv == nil {
		return false
	}
	return srv.kickPublishing(streamKey)
}

// Invalidate 让下一次 Available 重新探测，前端点重试或单测绕过缓存时用
func (s *Service) Invalidate() {
	s.mu.Lock()
	s.has = false
	s.mu.Unlock()
}

// tcpProbe 连一次上游 TCP 端口：NMS 对任意路径都会先建连，连得上即服务在跑，
// 不必发 HTTP 请求
func (s *Service) tcpProbe(ctx context.Context) error {
	s.mu.Lock()
	base := s.cfg.HTTPFLVBase
	s.mu.Unlock()

	u, err := url.Parse(base)
	if err != nil {
		return err
	}
	host := u.Host
	if u.Port() == "" {
		port := "80"
		if u.Scheme == "https" {
			port = "443"
		}
		host = net.JoinHostPort(u.Hostname(), port)
	}
	dialer := &net.Dialer{Timeout: probeTimeout}
	conn, err := dialer.DialContext(ctx, "tcp", host)
	if err != nil {
		return err
	}
	return conn.Close()
}

// SetAuthorizers attaches authoritative room state after API assembly. Until
// configured, both network media surfaces fail closed.
func (s *Service) SetAuthorizers(publish func(context.Context, string) bool, watch func(context.Context, string, string) bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.authorizePublish, s.authorizeWatch = publish, watch
}

func (s *Service) publishAllowed(ctx context.Context, key string) bool {
	s.mu.Lock()
	fn := s.authorizePublish
	s.mu.Unlock()
	return fn != nil && fn(ctx, key)
}

func (s *Service) watchAllowed(ctx context.Context, key, ticket string) bool {
	s.mu.Lock()
	fn := s.authorizeWatch
	s.mu.Unlock()
	return fn != nil && fn(ctx, key, ticket)
}
