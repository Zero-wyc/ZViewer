// Package config 集中解析运行环境与数据路径。
//
// 与 backend/src/services/paths.ts、server-env.ts 逐条对齐：
// 环境变量优先、默认值落在 <project-root>/config/ 下，
// 目的只有一个——让 Go 版与 Node 版读到同一份 config/、同一个 .env。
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

// CORSConfig 描述跨域策略，等价于 Node 侧 parseCorsOrigin 的三种形态：
// 任意来源（反射 Origin）/ 关闭 / 白名单。
type CORSConfig struct {
	// AllowAll 为 true 时反射请求的 Origin（credentials 场景不能写 '*'）
	AllowAll bool
	// Disabled 为 true 时不下发任何 CORS 头
	Disabled bool
	// Origins 为显式白名单
	Origins []string
}

// Config 是进程级只读配置，启动时解析一次。
type Config struct {
	ProjectRoot  string
	ConfigDir    string
	DatabasePath string
	UploadsDir   string
	AvatarsDir   string
	// Live2DDir 是房间级 Live2D 模型库（房主上传的模型解压到这里）。
	Live2DDir    string
	MediaDir     string
	FrontendDist string

	Port int
	Host string

	CORS   CORSConfig
	UseTLS bool
	// LoopbackHTTPPort 非 0 时，HTTPS 模式下额外在 127.0.0.1 上开一个纯 HTTP
	// 监听，供桌面控制台的内嵌浏览器使用（WebView2 不会让用户跳过自签证书错误页）。
	LoopbackHTTPPort int

	StartedAt    time.Time
	RestartCount int

	// SQLiteWAL 为 true 时把数据库切到 WAL 日志模式。
	//
	// **默认开启**（Node 后端已于 2026-10-25 删除，不再有第二个进程按
	// journal_mode=delete 打开同一个库）。WAL 下读不会被写阻塞，崩溃恢复
	// 只要重放 -wal 文件；代价是库里多出 `-wal` / `-shm` 两个旁文件，
	// 备份不能直接复制主文件（见 `db.Backup`）。
	// 需要退回旧模式时显式设 `SQLITE_WAL=0`。
	SQLiteWAL bool

	// AutoMigrate 为 true 时，启动路径在打开库之前先把「版本升级后结构变了」的库
	// 自动补到当前 schema：先 VACUUM INTO 备份，再在一个事务里补表补列。
	//
	// **默认开启**：用户装新版直接启动就该能用，不该先被 `--upgrade-db` 拦住。
	// 显式设 `DB_AUTO_MIGRATE=0` 可退回旧行为（结构不符就拒绝启动，由人工升级）。
	AutoMigrate bool

	// ShareMediaPort 是媒体 UDP 端口。
	//
	// 默认 3333：这个端口以前是 livekit-server 的语音端口，防火墙早就开着。
	// 语音改自建 SFU 之后由我们接管，升级时不用再改一遍端口映射。
	ShareMediaPort int
	// ShareMediaTCPPort 是媒体 TCP 端口，**不能**与网页端口同号。
	//
	// ZViewer 的媒体 UDP 与网页 HTTP 同号（3333），于是「UDP/TCP 同号」这条
	// 直觉在这里直接是错的：媒体 TCP 一旦也取 3333，就会先把网页端口绑走，
	// 后端随后监听 0.0.0.0:3333 失败、整个进程起不来（实测过）。
	// 所以未配置时用 3337（原 livekit 的 RTC TCP 口，防火墙早就开着）。
	// 解析后仍为 0 表示「不启用媒体 TCP」，只发生在网页端口恰好是 3337 时。
	ShareMediaTCPPort int
	// ShareMediaPublicIP 是 NAT 1:1 的公网地址（FRP/云主机/容器场景）。
	//
	// 可以留空：装配层（cmd）会在启动期用公共 STUN 探测一次，把探测到的
	// 地址作为**额外**候选下发（本地候选保留）。探测依赖出网 UDP，且要求
	// 宿主机端口与容器端口同号；不满足时必须显式配置，否则客户端拿到的
	// 候选只有内网地址——信令通、媒体连不上。
	ShareMediaPublicIP string
	// ShareMediaPublicPort 是媒体 UDP 端口在公网侧的真实端口，0 = 与本机同号。
	//
	// 路由器端口转发（`-p 53333:3333/udp`）、FRP / nps / 内网穿透把外部端口
	// 映射到本机媒体端口时必须显式配置：候选里写的是**对外端口**，写成本机
	// 端口，远端拿到的地址在公网上没有任何进程在听，表现就是「信令通、画面黑」。
	//
	// 这一项**探测不出来**：从内部发出的 STUN 只能看到数据包出 NAT 后被临时
	// 分配的源端口，和路由器上那条静态映射是两个互不相干的端口。
	ShareMediaPublicPort int
	// ShareMediaTCPPublicPort 是媒体 TCP 端口在公网侧的真实端口。
	// 0 表示按 ShareMediaPublicPort 与 ShareMediaPort 的差值推算（见 Load）。
	ShareMediaTCPPublicPort int
	// StunPublicPort 是自带 STUN 在公网侧的真实端口；0 同样按差值推算。
	StunPublicPort int
	// ShareSfuMode 决定屏幕共享走哪条媒体路径。
	//
	//   - `off`：只做浏览器直连（Piik 内嵌 SFU 不启用）；
	//   - `fallback`：直连不可行时由本机 SFU 中转（默认）；
	//   - `only`：不再下发直连候选，全部共享流量经本机转发。
	//
	// 中转走 ShareMediaPort/TCPPort，与语音共用同一对 listener。
	ShareSfuMode string
	// StunPort 是自带 STUN 反射端的 UDP 端口；0 表示关闭。默认 3334。
	//
	// 与 RTMP 推流的 3334/tcp 同号不同协议：部署方只需记住 3333/3334 这
	// 一组数字，不必再单独为 STUN 开一个陌生端口。公共 STUN 的端口由对方
	// 决定（3478 / 19302），改不了，也不占本机端口。
	StunPort int
	// StunHost 是 STUN 监听地址，空 = 0.0.0.0。
	StunHost string
	// StunPublicHost 是写进 ICE 配置的对外地址；空时取 ShareMediaPublicIP，
	// 再空则用启动期探测到的公网地址。都没有时**不下发自建 STUN 地址**：
	// 枚举到内网 IP 也写进去，只会让远端每个候选白试一次。
	StunPublicHost string
	// MediaRefreshInterval 是自动探测到的公网地址的复查间隔。
	//
	// 家宽重新拨号后公网 IP 会变，只在启动时探一次会让候选继续指向旧地址，
	// 表现是「本来能看，过一会儿又黑屏」。默认 10 分钟；0 表示不复查。
	// 仅对自动探测生效：显式配置 SHARE_MEDIA_PUBLIC_IP 时不复查。
	MediaRefreshInterval time.Duration
}

// mediaTCPFallbackPort 是媒体 TCP 的默认端口。
//
// 取 3337 是为了延续原 livekit 的端口布局：升级时防火墙规则一条都不用改。
const mediaTCPFallbackPort = 3337

// 屏幕共享中继的取值。默认 fallback：直连优先，打不通才由本机 SFU 转发。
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

// ShareSfuEnabled 报告是否启用屏幕共享的服务端中继。
func (c *Config) ShareSfuEnabled() bool { return c.ShareSfuMode != shareSfuOff }

// ShareSfuOnly 报告是否禁用浏览器直连、强制全部走中继。
func (c *Config) ShareSfuOnly() bool { return c.ShareSfuMode == shareSfuOnly }

// parsePortEnv 读取端口类环境变量：空 = 未配置（0）；其余必须落在 1..65535。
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

// resolvePublicPorts 结算三个对外端口与内网端口的映射关系。
//
// 规则：
//   - 显式给了 `SHARE_MEDIA_PUBLIC_PORT` 时以它为准，并求出整组端口的平移量
//     offset = 对外端口 − 本机端口；
//   - 媒体 TCP、STUN 没单独配置时按同一个 offset 推算——路由器与 FRP 的映射
//     几乎都是整组平移（3333→53333、3334→53334、3337→53337），一个变量覆盖
//     全部，正好补上「用户只改了其中一条、其余漏配」这个最常见的坑；
//   - 与本机同号一律归一成 0，下游只需判断「0 = 同号」；
//   - 推算越界（平移后超过 65535）就退回 0：宁可这一路不开公网通路，也不能
//     下发一个必然错误、还会把排查带偏的端口。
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

// normalizePublicPort 把「同号 / 未配置」统一收敛成 0（0 = 不做端口映射）。
func normalizePublicPort(localPort, configuredPort int) int {
	if configuredPort <= 0 || localPort <= 0 || configuredPort == localPort {
		return 0
	}
	return configuredPort
}

// shiftPort 按整组平移量推算某个端口的对外端口；越界返回 0。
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

// resolveMediaTCPPort 结算媒体 TCP 端口。
//
// 未配置（0）与「与网页同号」都退回 3337；网页本身占着 3337 时返回 0
// （= 不启用媒体 TCP）——再没有第二个惯用端口可借，宁可只走 UDP，也不能
// 去抢网页端口。
func resolveMediaTCPPort(tcpPort, httpPort int) int {
	if tcpPort != 0 && tcpPort != httpPort {
		return tcpPort
	}
	if httpPort == mediaTCPFallbackPort {
		return 0
	}
	return mediaTCPFallbackPort
}

// Load 解析配置。调用前应先调用 LoadDotEnv。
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
		// 与 RTMP 的 3334/tcp 同号、协议不同，不冲突。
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

	// 桌面控制台的内嵌浏览器端口：只做本机回环，非法值直接忽略（不致命）。
	if raw := os.Getenv("LOOPBACK_HTTP_PORT"); raw != "" {
		if port, err := strconv.Atoi(raw); err == nil && port > 0 && port <= 65535 {
			cfg.LoopbackHTTPPort = port
		}
	}

	// 媒体 TCP 端口的最终结算放在 PORT 之后：它要跟网页端口比。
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

// deprecatedEnvPrefixes 是旧版（LiveKit 时代）的变量前缀。
//
// 这些变量现在完全不读：设了不报错、也不生效。最坏的情况是用户照着旧
// 教程改了 LIVEKIT_TURN_*，以为媒体链路换成了 TURN，实际仍然走本进程的
// 端口，只能靠「画面黑」来发现。启动时汇总成一条告警，而不是逐条刷屏——
// 有的 compose 文件一次能带进来七八个。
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

// EnsureDirs 创建全部数据目录（与 paths.ts#ensureDataDirs 等价）。
func (c *Config) EnsureDirs() error {
	dirs := []string{c.ConfigDir, c.UploadsDir, c.AvatarsDir, c.Live2DDir, c.MediaDir, filepath.Dir(c.DatabasePath)}
	for _, dir := range dirs {
		// 空串说明调用方没走 Load（单测手搓 Config），跳过而不是尝试创建 ""。
		if dir == "" {
			continue
		}
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("创建目录失败 %s: %w", dir, err)
		}
	}
	return nil
}

// resolveProjectRoot 定位项目根目录。
//
// Node 版的规则是：PROJECT_ROOT 环境变量 > pkg 运行时取 execPath 目录 > 源码运行时上溯三级。
// Go 版是单一二进制，没有"源码运行"这一层，因此补一条更实用的兜底：
// 从工作目录向上找同时含 frontend/ 与 backend/ 的目录，找不到再退回可执行文件目录。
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

// findProjectRootUpward 逐级向上探测项目特征目录。
//
// 判据是「同时有 frontend 与后端源码目录」。**backend-go 也算后端目录**：
// 删掉 Node 的 backend/ 之后，只认 backend 会让 `go run` 从 backend-go 起步时
// 一路向上找不到根，最后退到临时目录——表现为「数据库空了、设置全丢」，
// 而且只在开发态（go run 的 exe 在 TEMP）才出现，很难联想到根目录探测。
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

// resolveDatabasePath 复刻 paths.ts 的 DATABASE_URL 规则：
// 绝对路径原样使用；相对路径相对 CONFIG_DIR 解析（而非 cwd）。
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

// LoadDotEnv 读取项目根与当前工作目录下的 .env，语义对齐 dotenv：
// 不覆盖已存在的环境变量，支持 KEY=VALUE、# 注释与成对引号。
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

// describePlatform 仅用于启动日志，确认交叉编译目标。
func describePlatform() string {
	return runtime.GOOS + "/" + runtime.GOARCH
}

// Platform 返回当前构建平台标识（如 windows/amd64）。
func Platform() string { return describePlatform() }

// DetectProjectRoot 在加载 .env 之前先探测项目根：
// 引导阶段 argv/env 里可能还没有 PROJECT_ROOT，需要靠目录特征定位。
func DetectProjectRoot() string { return resolveProjectRoot() }

// envInt 读一个非负整数；未设置、解析失败或为负都退回默认值。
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

// envBool 把 `1/true/on/yes` 当作真，其余（含未设置）当作假。
func envBool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "on", "yes":
		return true
	default:
		return false
	}
}
