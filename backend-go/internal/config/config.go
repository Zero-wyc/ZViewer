// Package config 集中解析运行环境与数据路径：环境变量优先，默认值落在
// 与旧版共用同一份 config/ 和 .env
package config

import (
	"bufio"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// CORSConfig 描述跨域策略，三种形态：任意来源（反射 Origin）、关闭、白名单
type CORSConfig struct {
	// AllowAll 为 true 时反射请求的 Origin（credentials 场景不能写 '*'）
	AllowAll bool
	// Disabled 为 true 时不下发任何 CORS 头
	Disabled bool
	// Origins 为显式白名单
	Origins []string
}

// Config 是进程级只读配置，启动时解析一次
type Config struct {
	ProjectRoot  string
	ConfigDir    string
	DatabasePath string
	UploadsDir   string
	AvatarsDir   string
	// Live2DDir 是房间级 Live2D 模型库（房主上传的模型解压到这里）
	Live2DDir    string
	MediaDir     string
	FrontendDist string

	Port int
	Host string

	CORS   CORSConfig
	UseTLS bool
	// LoopbackHTTPPort 非 0 时，HTTPS 模式下额外在 127.0.0.1 上开一个纯 HTTP
	// 监听，供桌面控制台的内嵌浏览器使用（WebView2 不让用户跳过自签证书错误页）
	LoopbackHTTPPort int

	StartedAt    time.Time
	RestartCount int

	// SQLiteWAL 为 true 时把数据库切到 WAL 日志模式，默认开启。WAL 下读不阻塞
	// 写，崩溃后重放 -wal 即可恢复；库目录会多出 -wal / -shm，备份不能只复制
	// 主文件。设 SQLITE_WAL=0 退回旧模式
	SQLiteWAL bool

	// AutoMigrate 为 true 时，启动前先 VACUUM INTO 备份，再在一个事务里把库结构
	// 补到当前版本，默认开启。设 DB_AUTO_MIGRATE=0 则结构不符即拒绝启动
	AutoMigrate bool

	// ShareMediaPort 是媒体 UDP 端口，默认 3333（沿用原 livekit 语音端口，
	// 防火墙已放开）
	ShareMediaPort int
	// ShareMediaTCPPort 是媒体 TCP 端口，不能与网页端口同号：网页与媒体 UDP 都
	// 占 3333，媒体 TCP 再取 3333 会导致后端绑定失败、进程起不来。未配置时用
	// 3337；解析后为 0 表示网页端口恰为 3337，此时不启用媒体 TCP
	ShareMediaTCPPort int
	// ShareMediaPublicIP 是 NAT 1:1 的公网地址（FRP / 云主机 / 容器）。留空时由
	// 启动期 STUN 探测，作为额外候选下发；探测不可用又未显式配置时，客户端只
	// 拿得到内网地址，表现为信令通、媒体连不上
	ShareMediaPublicIP string
	// ShareMediaPublicPort 是媒体 UDP 在公网侧的真实端口，0 = 与本机同号。
	// 路由器端口转发、FRP、内网穿透必须显式配置：候选里写的是对外端口。
	// 该值探测不出来，只能由部署方提供
	ShareMediaPublicPort int
	// ShareMediaTCPPublicPort 是媒体 TCP 端口在公网侧的真实端口。
	// 0 表示按 ShareMediaPublicPort 与 ShareMediaPort 的差值推算（见 Load）
	ShareMediaTCPPublicPort int
	// StunPublicPort 是自带 STUN 在公网侧的真实端口；0 同样按差值推算
	StunPublicPort int
	// ShareSfuMode 决定屏幕共享的媒体路径：off 只直连；fallback 直连不可行时
	// 由本机 SFU 中转（默认）；only 全部经本机转发。中转与语音共用
	// ShareMediaPort/TCPPort。
	ShareSfuMode string
	// StunPort 是自带 STUN 的 UDP 端口，默认 3334，0 表示关闭。与 RTMP 的
	// 3334/tcp 同号不同协议，部署时只需记住 3333/3334 这一组
	StunPort int
	// StunHost 是 STUN 监听地址，空 = 0.0.0.0
	StunHost string
	// StunPublicHost 是写进 ICE 配置的对外地址，空时依次取 ShareMediaPublicIP、
	// 启动期探测到的公网地址；都没有则不下发自建 STUN
	StunPublicHost string
	// MediaRefreshInterval 是探测到的公网地址的复查间隔，默认 10 分钟，0 表示
	// 不复查。仅对自动探测生效，显式配置的地址不复查
	MediaRefreshInterval time.Duration
}

// mediaTCPFallbackPort 是媒体 TCP 的默认端口 3337，沿用原 livekit 的端口布局
const mediaTCPFallbackPort = 3337

// 屏幕共享中继的取值，默认 fallback：直连优先，打不通才由本机 SFU 转发
const (
	shareSfuOff      = "off"
	shareSfuFallback = "fallback"
	shareSfuOnly     = "only"
)

func parseShareSfuMode(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case shareSfuOff:
		return shareSfuOff, nil
	case shareSfuFallback, "":
		return shareSfuFallback, nil
	case shareSfuOnly:
		return shareSfuOnly, nil
	}
	return "", fmt.Errorf("SHARE_SFU_MODE 非法: %q（可选 off / fallback / only）", raw)
}

// ShareSfuEnabled 报告是否启用屏幕共享的服务端中继
func (c *Config) ShareSfuEnabled() bool { return c.ShareSfuMode != shareSfuOff }

// ShareSfuOnly 报告是否禁用浏览器直连、强制全部走中继
func (c *Config) ShareSfuOnly() bool { return c.ShareSfuMode == shareSfuOnly }

// parsePortEnv 读取端口类环境变量：空 = 未配置（0）；其余必须落在 1..65535
func parsePortEnv(name string) (int, error) {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return 0, nil
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port <= 0 || port > 65535 {
		return 0, fmt.Errorf("%s 非法: %q", name, raw)
	}
	return port, nil
}

// resolvePublicPorts 结算三个对外端口与本机端口的映射。
//
// 显式配置 SHARE_MEDIA_PUBLIC_PORT 时以它为准并求出整组平移量；媒体 TCP、STUN
// 未单独配置时按同一平移量推算（映射通常整组平移）；与本机同号归一成 0；
// 平移后越界则退回 0，不下发必然错误的端口
func (c *Config) resolvePublicPorts() {
	offset := 0
	if c.ShareMediaPublicPort > 0 && c.ShareMediaPort > 0 && c.ShareMediaPublicPort != c.ShareMediaPort {
		offset = c.ShareMediaPublicPort - c.ShareMediaPort
	}
	c.ShareMediaPublicPort = normalizePublicPort(c.ShareMediaPort, c.ShareMediaPublicPort)
	c.ShareMediaTCPPublicPort = normalizePublicPort(c.ShareMediaTCPPort, c.ShareMediaTCPPublicPort)
	if c.ShareMediaTCPPublicPort == 0 && offset != 0 {
		c.ShareMediaTCPPublicPort = shiftPort(c.ShareMediaTCPPort, offset)
	}
	c.StunPublicPort = normalizePublicPort(c.StunPort, c.StunPublicPort)
	if c.StunPublicPort == 0 && offset != 0 {
		c.StunPublicPort = shiftPort(c.StunPort, offset)
	}
}

// normalizePublicPort 把「同号 / 未配置」统一收敛成 0（0 = 不做端口映射）
func normalizePublicPort(localPort, configuredPort int) int {
	if configuredPort <= 0 || localPort <= 0 || configuredPort == localPort {
		return 0
	}
	return configuredPort
}

// shiftPort 按整组平移量推算某个端口的对外端口；越界返回 0
func shiftPort(localPort, offset int) int {
	if localPort <= 0 || offset == 0 {
		return 0
	}
	mapped := localPort + offset
	if mapped <= 0 || mapped > 65535 {
		return 0
	}
	return mapped
}

// resolveMediaTCPPort 结算媒体 TCP 端口。未配置或与网页同号时退回 3337；
// 网页本身占用 3337 时返回 0（不启用媒体 TCP），不去抢网页端口
func resolveMediaTCPPort(tcpPort, httpPort int) int {
	if tcpPort != 0 && tcpPort != httpPort {
		return tcpPort
	}
	if httpPort == mediaTCPFallbackPort {
		return 0
	}
	return mediaTCPFallbackPort
}

// Load 解析配置。调用前应先调用 LoadDotEnv
func Load() (*Config, error) {
	root := resolveProjectRoot()
	configDir := envOr("CONFIG_DIR", filepath.Join(root, "config"))

	cfg := &Config{
		ProjectRoot:  root,
		ConfigDir:    configDir,
		DatabasePath: resolveDatabasePath(configDir),
		UploadsDir:   envOr("UPLOADS_DIR", filepath.Join(configDir, "uploads")),
		MediaDir:     envOr("MEDIA_DIR", filepath.Join(configDir, "media")),
		FrontendDist: filepath.Join(root, "frontend", "dist"),
		Port:         3333,
		Host:         os.Getenv("HOST"),
		CORS:         parseCORSOrigin(os.Getenv("CORS_ORIGIN")),
		UseTLS:       os.Getenv("HTTPS") == "true",
		StartedAt:    time.Now(),
		SQLiteWAL:    os.Getenv("SQLITE_WAL") != "0",
		AutoMigrate:  os.Getenv("DB_AUTO_MIGRATE") != "0",

		ShareMediaPort:     3333,
		ShareMediaTCPPort:  mediaTCPFallbackPort,
		ShareMediaPublicIP: strings.TrimSpace(os.Getenv("SHARE_MEDIA_PUBLIC_IP")),
		ShareSfuMode:       shareSfuFallback,
		// 与 RTMP 的 3334/tcp 同号、协议不同，不冲突
		StunPort:       3334,
		StunHost:       strings.TrimSpace(os.Getenv("STUN_HOST")),
		StunPublicHost: strings.TrimSpace(os.Getenv("STUN_PUBLIC_HOST")),

		MediaRefreshInterval: 10 * time.Minute,
	}
	if raw := os.Getenv("STUN_PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil || port < 0 || port > 65535 {
			return nil, fmt.Errorf("STUN_PORT 非法: %q", raw)
		}
		cfg.StunPort = port
	}
	if cfg.StunPublicHost == "" {
		cfg.StunPublicHost = cfg.ShareMediaPublicIP
	}
	if raw := strings.TrimSpace(os.Getenv("SHARE_MEDIA_REFRESH_INTERVAL")); raw != "" {
		interval, err := time.ParseDuration(raw)
		if err != nil || interval < 0 {
			return nil, fmt.Errorf("SHARE_MEDIA_REFRESH_INTERVAL 非法: %q（形如 10m，0 表示关闭）", raw)
		}
		cfg.MediaRefreshInterval = interval
	}
	if raw := os.Getenv("SHARE_SFU_MODE"); raw != "" {
		mode, err := parseShareSfuMode(raw)
		if err != nil {
			return nil, err
		}
		cfg.ShareSfuMode = mode
	}
	if raw := os.Getenv("SHARE_MEDIA_TCP_PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil || port < 0 || port > 65535 {
			return nil, fmt.Errorf("SHARE_MEDIA_TCP_PORT 非法: %q", raw)
		}
		cfg.ShareMediaTCPPort = port
	}
	if raw := os.Getenv("SHARE_MEDIA_PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil || port <= 0 || port > 65535 {
			return nil, fmt.Errorf("SHARE_MEDIA_PORT 非法: %q", raw)
		}
		cfg.ShareMediaPort = port
	}
	publicPort, err := parsePortEnv("SHARE_MEDIA_PUBLIC_PORT")
	if err != nil {
		return nil, err
	}
	tcpPublicPort, err := parsePortEnv("SHARE_MEDIA_TCP_PUBLIC_PORT")
	if err != nil {
		return nil, err
	}
	stunPublicPort, err := parsePortEnv("STUN_PUBLIC_PORT")
	if err != nil {
		return nil, err
	}
	cfg.ShareMediaPublicPort = publicPort
	cfg.ShareMediaTCPPublicPort = tcpPublicPort
	cfg.StunPublicPort = stunPublicPort
	cfg.AvatarsDir = envOr("AVATARS_DIR", filepath.Join(cfg.UploadsDir, "avatars"))
	cfg.Live2DDir = envOr("LIVE2D_DIR", filepath.Join(cfg.UploadsDir, "live2d"))

	if raw := os.Getenv("PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil || port <= 0 || port > 65535 {
			return nil, fmt.Errorf("PORT 非法: %q", raw)
		}
		cfg.Port = port
	}

	// 内嵌浏览器端口只做本机回环，非法值直接忽略
	if raw := os.Getenv("LOOPBACK_HTTP_PORT"); raw != "" {
		if port, err := strconv.Atoi(raw); err == nil && port > 0 && port <= 65535 {
			cfg.LoopbackHTTPPort = port
		}
	}

	// 媒体 TCP 端口的最终结算放在 PORT 之后：它要跟网页端口比
	cfg.ShareMediaTCPPort = resolveMediaTCPPort(cfg.ShareMediaTCPPort, cfg.Port)
	cfg.resolvePublicPorts()
	if raw := os.Getenv("RESTART_COUNT"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			cfg.RestartCount = n
		}
	}
	warnDeprecatedEnvironment()
	return cfg, nil
}

// deprecatedEnvPrefixes 是 LiveKit 时代的变量前缀，现在完全不读：设了不报错、
// 也不生效，启动时汇总成一条告警
var deprecatedEnvPrefixes = []string{"LIVEKIT_"}

func warnDeprecatedEnvironment() {
	var found []string
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		for _, prefix := range deprecatedEnvPrefixes {
			if strings.HasPrefix(name, prefix) {
				found = append(found, name)
				break
			}
		}
	}
	if len(found) == 0 {
		return
	}
	sort.Strings(found)
	log.Printf("[warn] 检测到 %d 个已废弃的 LiveKit 环境变量（不再读取，设了也不生效）：%s。媒体端口与对外地址请改用 SHARE_MEDIA_PORT / SHARE_MEDIA_PUBLIC_IP / SHARE_MEDIA_PUBLIC_PORT / SHARE_MEDIA_TCP_PORT / STUN_PORT",
		len(found), strings.Join(found, "、"))
}

// EnsureDirs 创建全部数据目录
func (c *Config) EnsureDirs() error {
	dirs := []string{c.ConfigDir, c.UploadsDir, c.AvatarsDir, c.Live2DDir, c.MediaDir, filepath.Dir(c.DatabasePath)}
	for _, dir := range dirs {
		// 空串说明调用方没走 Load（单测手搓 Config），跳过而不是创建 ""
		if dir == "" {
			continue
		}
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("创建目录失败 %s: %w", dir, err)
		}
	}
	return nil
}

// resolveProjectRoot 定位项目根目录：PROJECT_ROOT > 向上查找同时含 frontend/
// 与后端目录的路径 > 可执行文件目录
func resolveProjectRoot() string {
	if v := strings.TrimSpace(os.Getenv("PROJECT_ROOT")); v != "" {
		return v
	}
	if cwd, err := os.Getwd(); err == nil {
		if found := findProjectRootUpward(cwd); found != "" {
			return found
		}
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		if found := findProjectRootUpward(dir); found != "" {
			return found
		}
		return dir
	}
	cwd, _ := os.Getwd()
	return cwd
}

// findProjectRootUpward 逐级向上探测项目特征目录（同时含 frontend 与后端源码）。
// backend-go 也算后端目录，否则 go run 从该目录起步会一路找不到根，退回临时
// 目录，表现为数据库为空、设置全丢
func findProjectRootUpward(start string) string {
	dir := start
	for i := 0; i < 8; i++ {
		hasFrontend := isDir(filepath.Join(dir, "frontend"))
		hasBackend := isDir(filepath.Join(dir, "backend")) || isDir(filepath.Join(dir, "backend-go"))
		if hasFrontend && hasBackend {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ""
}

// resolveDatabasePath 按 DATABASE_URL 规则解析：绝对路径原样使用，
// 相对路径相对 CONFIG_DIR 解析（而非 cwd）
func resolveDatabasePath(configDir string) string {
	raw := os.Getenv("DATABASE_URL")
	if raw == "" {
		return filepath.Join(configDir, "dev.sqlite")
	}
	if filepath.IsAbs(raw) {
		return raw
	}
	return filepath.Join(configDir, raw)
}

func parseCORSOrigin(value string) CORSConfig {
	switch {
	case value == "":
		return CORSConfig{AllowAll: true}
	case value == "false":
		return CORSConfig{Disabled: true}
	case value == "*":
		return CORSConfig{AllowAll: true}
	default:
		parts := strings.Split(value, ",")
		origins := make([]string, 0, len(parts))
		for _, p := range parts {
			if v := strings.TrimSpace(p); v != "" {
				origins = append(origins, v)
			}
		}
		return CORSConfig{Origins: origins}
	}
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func isDir(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.IsDir()
}

// LoadDotEnv 读取项目根与当前工作目录下的 .env：不覆盖已存在的环境变量，
// 支持 KEY=VALUE、# 注释与成对引号
func LoadDotEnv(projectRoot string) {
	candidates := []string{filepath.Join(projectRoot, ".env"), filepath.Join(projectRoot, "backend", ".env")}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates, filepath.Join(cwd, ".env"))
	}
	for _, path := range candidates {
		loadOneDotEnv(path)
	}
}

func loadOneDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		if len(value) >= 2 {
			switch {
			case value[0] == '"' && value[len(value)-1] == '"':
				value = value[1 : len(value)-1]
			case value[0] == '\'' && value[len(value)-1] == '\'':
				value = value[1 : len(value)-1]
			}
		}
		if key == "" {
			continue
		}
		if _, exists := os.LookupEnv(key); !exists {
			_ = os.Setenv(key, value)
		}
	}
}

// describePlatform 仅用于启动日志，确认交叉编译目标
func describePlatform() string {
	return runtime.GOOS + "/" + runtime.GOARCH
}

// Platform 返回当前构建平台标识（如 windows/amd64）
func Platform() string { return describePlatform() }

// DetectProjectRoot 在加载 .env 之前先探测项目根：
// 引导阶段 argv/env 里可能还没有 PROJECT_ROOT，需要靠目录特征定位
func DetectProjectRoot() string { return resolveProjectRoot() }

// envInt 读一个非负整数；未设置、解析失败或为负都退回默认值
func envInt(name string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < 0 {
		return fallback
	}
	return value
}

// envBool 把 `1/true/on/yes` 当作真，其余（含未设置）当作假
func envBool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "on", "yes":
		return true
	default:
		return false
	}
}
