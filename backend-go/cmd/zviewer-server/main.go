// Command zviewer-server 是 ZViewer 后端入口。
//
// 与旧版共用同一个 SQLite 库和 config/
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"zviewer/backend/internal/anich"
	"zviewer/backend/internal/anime"
	"zviewer/backend/internal/anisubs"
	"zviewer/backend/internal/api"
	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/bilibili"
	"zviewer/backend/internal/cms"
	"zviewer/backend/internal/config"
	"zviewer/backend/internal/crawler"
	"zviewer/backend/internal/danmaku"
	"zviewer/backend/internal/db"
	"zviewer/backend/internal/easytier"
	"zviewer/backend/internal/hghub"
	"zviewer/backend/internal/instance"
	"zviewer/backend/internal/kazumi"
	"zviewer/backend/internal/ncm"
	"zviewer/backend/internal/netproxy"
	"zviewer/backend/internal/openlist"
	"zviewer/backend/internal/proxy"
	"zviewer/backend/internal/realtime"
	"zviewer/backend/internal/room"
	"zviewer/backend/internal/serverfiles"
	"zviewer/backend/internal/share/piikbridge"
	"zviewer/backend/internal/share/sfu"
	"zviewer/backend/internal/share/stunserver"
	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/ssl"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/subtitle"
	"zviewer/backend/internal/twitch"
	"zviewer/backend/internal/updater"
	"zviewer/backend/internal/voicertc"
	"zviewer/backend/internal/whip"
)

func main() {
	log.SetFlags(log.LstdFlags)
	log.SetPrefix("")

	// `--mcp` 是独立的 MCP stdio 入口，必须放在 config.Load 之前：
	// 不读 .env、不连库、不起服务，缺 JWT 密钥也不能拦
	if args := os.Args[1:]; hasFlag(args, "--mcp") {
		os.Exit(runMCP(args))
	}

	// 先定位项目根再读 .env，其中可能写着 PROJECT_ROOT / CONFIG_DIR
	root := config.DetectProjectRoot()
	config.LoadDotEnv(root)

	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("[config] %v", err)
	}

	// `--gen-cert` 签完即退出，不连库、不起服务，必须在 db.Open 之前分流
	if args := os.Args[1:]; hasFlag(args, "--gen-cert") {
		if hasFlag(args, "--help") || hasFlag(args, "-h") {
			ssl.PrintUsage(os.Stdout)
			return
		}
		if err := ssl.RunGenCert(context.Background(), args, cfg.ConfigDir, os.Stdout); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] 证书生成失败: %v\n", err)
			fmt.Fprintln(os.Stderr, "  如需继续使用自签证书，请加 --selfsigned 参数")
			os.Exit(1)
		}
		return
	}

	if err := cfg.EnsureDirs(); err != nil {
		log.Fatalf("[config] %v", err)
	}

	// `--import-rules` / `--export-rules` 只动规则文件，放在数据库初始化之前，
	// 库结构有问题时也能导入导出
	if args := os.Args[1:]; hasFlag(args, "--import-rules") || hasFlag(args, "--export-rules") {
		os.Exit(runRulesCLI(args, cfg, os.Stdout, os.Stderr))
	}

	// 删除旧版遗留文件
	if cleaned := updater.CleanLegacyArtifacts(cfg.ProjectRoot, cfg.MediaDir, log.Printf); !cleaned.Empty() {
		log.Printf("[cleanup] 已清理 v4 遗留文件 %d 项（约 %.1f MB）：%s",
			len(cleaned.Removed), float64(cleaned.Freed)/(1<<20), strings.Join(cleaned.Removed, ", "))
	}

	// `--init-db` 是唯一的建表入口，只用于空库；必须走 OpenForInit，
	// 库里还没有表时 Open 的结构校验会直接失败
	if args := os.Args[1:]; hasFlag(args, "--init-db") {
		initConn, err := db.OpenForInit(cfg.DatabasePath, cfg.SQLiteWAL)
		if err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		defer initConn.Close()

		ctx := context.Background()
		if err := db.InitSchema(ctx, initConn); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		if err := db.EnsureIndexes(ctx, initConn); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		adminUser, _ := flagValue(args, "--admin-user")
		password, created, err := db.SeedAdmin(ctx, initConn, adminUser)
		if err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		// 建表后自检，确认 schema.sql 与 VerifySchema 口径一致
		if err := db.VerifySchema(initConn); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] 建表后自检失败: %v\n", err)
			os.Exit(1)
		}

		fmt.Printf("  [完成] 数据库已初始化: %s\n", cfg.DatabasePath)
		fmt.Printf("         表 %d 张，日志模式 %s\n", len(db.RequiredTables), journalLabel(cfg.SQLiteWAL))
		if created {
			name, _ := flagValue(args, "--admin-user")
			if name == "" {
				name = "root"
			}
			fmt.Printf("\n  初始管理员: %s / %s\n", name, password)
			fmt.Println("  初始密码默认为 root，请立刻登录并在「个人设置」里修改。")
		}
		return
	}

	// `--upgrade-db` 把旧库补到当前结构，需显式触发且必须先于 db.Open，
	// 结构不全时 Open 会拒绝启动
	if args := os.Args[1:]; hasFlag(args, "--upgrade-db") {
		if _, statErr := os.Stat(cfg.DatabasePath); statErr != nil {
			fmt.Fprintf(os.Stderr, "  [错误] 数据库文件不存在: %s\n", cfg.DatabasePath)
			fmt.Fprintln(os.Stderr, "  新库请改用 --init-db 初始化")
			os.Exit(1)
		}
		upConn, err := db.OpenForInit(cfg.DatabasePath, cfg.SQLiteWAL)
		if err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		defer upConn.Close()

		ctx := context.Background()
		plan, err := db.PlanUpgrade(upConn)
		if err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		if plan.Empty() {
			fmt.Printf("  [跳过] 数据库结构已是当前版本: %s\n", cfg.DatabasePath)
			return
		}

		fmt.Printf("  [检查] %s\n", cfg.DatabasePath)
		for _, line := range plan.Describe() {
			fmt.Printf("         %s\n", line)
		}
		// 备份名与手工备份同一口径：<库文件>.bak-<时间戳>
		backup := cfg.DatabasePath + ".bak-" + time.Now().Format("20060102-150405")
		if _, err := db.UpgradeSchema(ctx, upConn, backup); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			// 失败可能发生在备份之前，只在备份确实存在时提示回滚路径
			if _, statErr := os.Stat(backup); statErr == nil {
				fmt.Fprintf(os.Stderr, "  改动前备份: %s（需要回滚时用它覆盖当前库）\n", backup)
			}
			os.Exit(1)
		}
		if err := db.EnsureIndexes(ctx, upConn); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		fmt.Printf("  [完成] 已补建 %d 张表、%d 个列\n", len(plan.MissingTables), plan.ColumnCount())
		fmt.Printf("         备份: %s\n", backup)
		return
	}

	// 先把库结构补到当前版本，否则 db.Open 会因缺表缺列拒绝启动
	// DB_AUTO_MIGRATE=0 时关闭，需手动执行 --upgrade-db
	if err := autoMigrateDatabase(cfg); err != nil {
		log.Fatalf("[db] 自动升级数据库结构失败: %v", err)
	}

	conn, err := db.Open(cfg.DatabasePath, cfg.SQLiteWAL)
	if err != nil {
		// 仅库文件不存在时自动初始化，库存在但结构不符说明自动升级失败，不能建空表覆盖
		if !errors.Is(err, db.ErrNotExist) {
			log.Fatalf("[db] %v", err)
		}
		log.Printf("[db] 首次启动，正在初始化数据库: %s", cfg.DatabasePath)
		if bootErr := bootstrapFreshDatabase(cfg); bootErr != nil {
			log.Fatalf("[db] 数据库初始化失败: %v", bootErr)
		}
		conn, err = db.Open(cfg.DatabasePath, cfg.SQLiteWAL)
		if err != nil {
			log.Fatalf("[db] %v", err)
		}
	}
	defer conn.Close()

	// 补建 Go 侧需要的索引，幂等且不改表结构；后续业务查询都假设索引已存在
	if err := db.EnsureIndexes(context.Background(), conn); err != nil {
		log.Fatalf("[db] %v", err)
	}

	// `--backup-db <目标文件>` 是独立的热备份入口，快照写完即退出，
	// 不启动 HTTP / Socket 服务，也不动源库
	if args := os.Args[1:]; hasFlag(args, "--backup-db") {
		dest, ok := flagValue(args, "--backup-db")
		if !ok {
			fmt.Fprintln(os.Stderr, "用法: zviewer-server --backup-db <目标文件>")
			os.Exit(1)
		}
		if err := db.Backup(context.Background(), conn, dest); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			os.Exit(1)
		}
		info, statErr := os.Stat(dest)
		if statErr == nil {
			fmt.Printf("  [完成] 数据库已备份到 %s（%.1f KB）\n", dest, float64(info.Size())/1024)
		} else {
			fmt.Printf("  [完成] 数据库已备份到 %s\n", dest)
		}
		return
	}

	tokens, err := auth.NewManager(cfg.ConfigDir)
	if err != nil {
		log.Fatalf("[auth] %v", err)
	}

	users := store.NewUsers(conn)
	settings := store.NewSettings(conn)
	audit := store.NewAudit(conn)

	movies := store.NewMovies(conn)
	rooms := store.NewRooms(conn)
	mounts := store.NewMounts(conn)
	tracks := store.NewTracks(conn)
	metas := store.NewMetas(conn)
	sessions := store.NewSessions(conn)
	serverFolders := store.NewServerFolders(conn)

	// 实时层构造顺序固定：socket 服务端 → 广播适配器 → 房间业务，三者单向依赖
	socketSrv := sio.NewServer(sio.Options{})
	hub := realtime.NewSocketHub(socketSrv)
	// 一起听的播放基线，内存 + DB；hub 构造完再注入，isHostOnline 需要核对连接
	musicMemory := room.NewMusicMemory(conn)
	musicMemory.SetLogger(log.Default())
	musicMemory.SetHub(hub)
	// 屏幕共享中继与语音共用同一个 Media，一个 Media 只有一对 UDP/TCP listener
	var (
		mediaPlane *sfu.Media
		// roomSvc 先声明后赋值：voiceRTC 需要它判房主，它又要持有 voiceRTC
		roomSvc *room.Service
	)
	// 媒体 TCP 端口为 0 表示不启用（网页端口恰为 3337 时），不能当作与 UDP 同号
	// 对外地址：显式配置优先，否则探测一次
	mediaPublicIP, publicIPFromConfig := resolveMediaPublicIPOrEmpty(cfg)
	engineOptions := sfu.EngineOptions{
		Port:     cfg.ShareMediaPort,
		PublicIP: mediaPublicIP,
		// 对外端口：内网端口被路由器 / Docker / FRP 映射时，候选里必须写外部端口
		PublicPort:    cfg.ShareMediaPublicPort,
		PublicTCPPort: cfg.ShareMediaTCPPublicPort,
		// 自动探测到公网地址时保留回环候选，桌面端本机用 127.0.0.1 打开页面
		IncludeLoopback: cfg.ShareMediaPublicIP == "",
		DisableTCP:      cfg.ShareMediaTCPPort == 0,
	}
	if !engineOptions.DisableTCP {
		engineOptions.TCPPort = cfg.ShareMediaTCPPort
	}
	var mediaEngine *sfu.Engine
	if engine, engineErr := sfu.NewEngine(engineOptions); engineErr != nil {
		// 媒体端口不可用：语音与屏幕共享中继同时不可用，两者共用同一对 listener
		log.Printf("[media] 媒体端口不可用，语音与共享中继均不可用: %v", engineErr)
	} else {
		mediaEngine = engine
		mediaPlane = sfu.NewMedia(sfu.MediaOptions{
			// 传函数而非快照，公网 IP 变化后新建的语音连接要拿到新候选
			SettingsFunc: engine.Settings,
		})
		log.Printf("[media] 语音与屏幕共享中继已启用，媒体端口 %s", engine.Describe())
		warnIfRelayOnlyWithoutPublicAddress(cfg, mediaPublicIP)
	}

	// 媒体面没起来时 Media 为 nil，/api/voice/status 报不可用
	voiceRTC := voicertc.New(voicertc.Deps{
		Media: mediaPlane,
		Emit: func(socketID string, message voicertc.ServerMessage) {
			hub.EmitTo(socketID, voicertc.Event, message)
		},
		IsHost: func(ctx context.Context, socketID, roomID string) (bool, error) {
			if roomSvc == nil {
				// 语音消息不会早于房间服务构造，事件注册就在其中
				return false, nil
			}
			return roomSvc.IsRoomHost(ctx, socketID, roomID)
		},
		Logger: log.Default(),
	})

	// Piik 信令桥接承载屏幕共享，起不来不致命，前端通过 /api/share/capabilities 探测
	// 自建 STUN 让候选不依赖公共 STUN，端口被占只降级
	stunPublicHost := cfg.StunPublicHost
	if stunPublicHost == "" {
		// 探测到的公网 IP 要写进 STUN URL，否则浏览器拿到容器内网地址，候选全部白试
		stunPublicHost = mediaPublicIP
	}
	stunServer, stunErr := stunserver.Start(stunserver.Options{
		Host:       cfg.StunHost,
		Port:       cfg.StunPort,
		PublicHost: stunPublicHost,
		PublicPort: cfg.StunPublicPort,
	})
	if stunErr != nil {
		log.Printf("[stun] 未启用: %v（打洞将只依赖公共 STUN）", stunErr)
	} else if stunServer != nil {
		defer func() { _ = stunServer.Close() }()
		if urls := stunServer.URLs(); len(urls) > 0 {
			log.Printf("[stun] 已启用 %s（本机 %d/udp）", strings.Join(urls, ","), stunServer.Port())
		} else {
			// 没有对外地址时不下发本机地址，浏览器照它发包只会白等一轮
			log.Printf("[warn] [stun] 已在 %d/udp 监听，但没有可用的对外地址（%s）：不下发自建 STUN，浏览器将只用公共 STUN；公网部署请配置 SHARE_MEDIA_PUBLIC_IP",
				cfg.StunPort, stunServer.Reason())
		}
		// 端口自检须在 STUN 起来之后，才能覆盖 3334/udp 与 3337/tcp
		auditMediaPorts(cfg, stunServer, mediaEngine)
	}

	var shareSfu *piikbridge.SfuOptions
	if mediaEngine != nil && cfg.ShareSfuEnabled() {
		// 共享中继复用语音的监听：UDP 走 ShareMediaPort，TCP 走 ShareMediaTCPPort
		shareSfu = &piikbridge.SfuOptions{
			Settings: mediaEngine.Settings,
			Only:     cfg.ShareSfuOnly(),
		}
	}

	var piikShare *piikbridge.Bridge
	if bridge, bridgeErr := piikbridge.New(piikbridge.Options{
		PublicBaseURL:   &url.URL{Scheme: "http", Host: net.JoinHostPort("localhost", strconv.Itoa(cfg.Port))},
		AllowedOrigins:  cfg.CORS.Origins,
		AllowAllOrigins: cfg.CORS.AllowAll,
		// 房间状态跟着主库走，DATABASE_URL 指到挂载盘时房间码也落在那块盘
		StateDir: filepath.Dir(cfg.DatabasePath),
		Sfu:      shareSfu,
		StunURLs: stunServer.URLs(),
	}); bridgeErr != nil {
		log.Printf("[piik] 信令桥接未启用: %v", bridgeErr)
	} else {
		piikShare = bridge
		log.Printf("[piik] 信令已挂载 %s（房间映射：一个 ZViewer 房间一个 Piik 房间码，房间库 %s）",
			piikbridge.SignalPath, filepath.Join(filepath.Dir(cfg.DatabasePath), "piik-rooms.sqlite"))
	}

	// WHIP 推流（OBS 30+）的信令走主端口，媒体不中转：把 OBS 的 offer 交给
	// 内嵌 Piik SFU 的发布连接，观众复用同一条 WebRTC 观看链路
	var whipSignal whip.HostSignaler
	if piikShare != nil {
		whipSignal = piikShare
	}
	whipManager := whip.New(whip.Options{
		Signal: whipSignal,
		Authorize: func(ctx context.Context, roomID string) bool {
			current, findErr := rooms.FindByRoomID(ctx, roomID)
			if findErr != nil {
				return false
			}
			return current.Status == "active" && current.Mode == "screen-share" && current.ShareMethod == "stream-push"
		},
		Logger: log.Default(),
	})

	// EasyTier 提示在房间层（下发给 CLI）与 API 层（接收桌面端上报）共用同一份
	easytierStore := easytier.NewStore()
	roomSvc = room.NewService(room.Deps{
		DB:       conn,
		Rooms:    rooms,
		Sessions: sessions,
		Settings: settings,
		Movies:   movies,
		Comments: store.NewComments(conn),
		Metas:    metas,
		Users:    users,
		Playback: room.NewPlaybackMemory(conn),
		Hub:      hub,
		Logger:   log.Default(),
		Music:    musicMemory,
		NMS:      whipManager,

		VoiceRTC: voiceRTC,
		Easytier: easytierStore,
	})

	if piikShare != nil {
		// 房间关闭时回收 Piik 房间并删掉磁盘映射，同 ID 房间重开不会撞上旧房间码
		// 同时断开 WHIP 推流并清掉凭证，避免残留会话占着旧房间
		bridge := piikShare
		roomSvc.OnRoomClosed(func(roomID string) {
			whipManager.RevokeRoom(roomID)
			if err := bridge.Release(roomID); err != nil && !errors.Is(err, piikbridge.ErrNoRoom) {
				log.Printf("[piik] 回收房间 %s 失败: %v", roomID, err)
			}
		})
	}

	// 公网地址复查应对家宽重拨后的 IP 变化，只对自动探测生效，显式配置不覆盖
	refreshStop := make(chan struct{})
	defer close(refreshStop)
	go refreshMediaAddress(refreshStop, cfg, mediaEngine, stunServer, publicIPFromConfig, func(urls []string) {
		if piikShare != nil {
			piikShare.SetStunURLs(urls)
		}
	})

	// 流凭证解析器与服务器文件注册表被播放和字幕复用，只构造一次
	streamResolver := proxy.NewStreamResolver(movies, rooms, mounts)
	// 同一个 B站 服务实例给 API 与 B站番剧源共用，凭证缓存、WBI 密钥、buvid 都在实例内
	biliService := bilibili.NewService(conn)
	filesRegistry := serverfiles.NewRegistry(serverFolders, cfg.UploadsDir)

	// 规则目录默认落在 CONFIG_DIR；GUI 版已有 runtime/crawler 时保持原样
	if root, rootErr := crawler.UseDefaultRoot(cfg.ConfigDir); rootErr != nil {
		log.Printf("[crawler] 规则目录不可用，全网搜片将不可用: %v", rootErr)
	} else {
		log.Printf("[crawler] 规则目录=%s", root)
	}

	// HPP 插件目录挂在规则根下；规则根不可用时退到 CONFIG_DIR，不阻断启动
	hghubRoot := ""
	if root := crawler.ResolveRoot(); root != "" {
		hghubRoot = filepath.Join(root, "hghub")
	} else if strings.TrimSpace(cfg.ConfigDir) != "" {
		hghubRoot = filepath.Join(cfg.ConfigDir, "crawler", "hghub")
	}

	anichService := anich.NewService()

	server := api.New(api.Deps{
		Cfg:       cfg,
		DB:        conn,
		Users:     users,
		Settings:  settings,
		Audit:     audit,
		Movies:    movies,
		Rooms:     rooms,
		Mounts:    mounts,
		Tracks:    tracks,
		Metas:     metas,
		Stream:    streamResolver,
		OpenList:  openlist.NewClient(),
		Tokens:    tokens,
		Auth:      auth.NewAuthenticator(tokens, users),
		Bilibili:  biliService,
		Twitch:    twitch.New(),
		Bus:       hub,
		RoomSvc:   roomSvc,
		Socket:    socketSrv,
		Sessions:  sessions,
		PiikShare: piikShare,

		ServerFolders: serverFolders,
		Files:         filesRegistry,
		Subtitles:     subtitle.NewService(streamResolver, filesRegistry),
		CMS:           cms.NewService(settings),
		Anime:         anime.NewService(settings, biliService),
		AniSubs:       anisubs.NewService(settings),
		Kazumi:        kazumi.NewService(settings),
		AniCh:         anichService,
		HGHub:         hghub.NewService(hghubRoot, api.LocalVersion(cfg.ProjectRoot)),
		Danmaku:       danmaku.NewService(biliService, anichService.Client()),
		NCM:           ncm.NewService(conn),
		Whip:          whipManager,
		VoiceRTC:      voiceRTC,
		Easytier:      easytierStore,
	})

	// 心跳每 2s 推进进度、每 30s 清理陈旧缓存，必须在接客前启动
	broadcaster := room.NewBroadcaster(roomSvc, log.Default())
	broadcaster.Start()

	// 一起听服务器心跳：每 2s 广播 music:sync-heartbeat(source='server')，
	// 是观众进度的唯一权威来源；每 30s 清理陈旧基线缓存
	musicBroadcaster := room.NewMusicBroadcaster(roomSvc, log.Default())
	musicBroadcaster.Start()

	// 房间清理：启动即跑一轮，之后每小时删一次长期无人访问的房间，ctx 可取消以便优雅退出
	cleanupCtx, stopCleanup := context.WithCancel(context.Background())
	stopCleanupScheduler := roomSvc.StartCleanupScheduler(cleanupCtx)

	// HTTPS 模式下证书缺失时自动签本机自签证书；语音与屏幕共享在非安全上下文会被浏览器禁用
	certPaths := ssl.Paths(cfg.ConfigDir)
	if cfg.UseTLS {
		if !fileExists(certPaths.CertPath) || !fileExists(certPaths.KeyPath) {
			log.Printf("[HTTPS] SSL 证书不存在，自动生成本地自签证书...")
			if _, err := ssl.EnsureSelfSigned(ssl.SelfSignedOptions{
				Paths: certPaths,
				Log:   func(line string) { log.Print(line) },
			}); err != nil {
				log.Fatalf("[HTTPS] 自签证书生成失败: %v", err)
			}
			log.Printf("[HTTPS] 自签证书生成完成（浏览器首次访问需信任自签证书）")
		}
		log.Printf("[HTTPS] 使用证书: %s", certPaths.CertPath)
	}

	// 两个监听共用同一个 handler：主监听按配置走 HTTP / HTTPS，回环监听只给桌面壳内嵌页
	handler := server.Handler()
	httpServer := &http.Server{
		Addr:    listenAddr(cfg),
		Handler: handler,
		// 只设读头超时，媒体代理、SSE、长轮询的写持续时间可能很长，WriteTimeout 会掐断转发
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
		ErrorLog:          httpErrorLog(),
	}

	log.Printf("[start] ZViewer Go 后端 平台=%s 项目根=%s", config.Platform(), cfg.ProjectRoot)
	log.Printf("[start] 数据库=%s (journal=%s)", cfg.DatabasePath, journalLabel(cfg.SQLiteWAL))
	log.Printf("[start] 一起听音乐接口=进程内实现（无外部服务、无子进程）")
	// 番剧源 / 订阅 / 弹幕 / Twitch 直播多数在墙外，排障先确认进程走的哪个出口
	log.Printf("[start] 出站网络=%s（番剧源 / 订阅 / 弹幕 / Twitch）", netproxy.Describe())
	log.Printf("[start] 监听 %s", httpServer.Addr)

	// 先试绑端口，确认能监听后才写运行信息，避免第二个实例顶掉正在运行的实例
	if probe, err := net.Listen("tcp", httpServer.Addr); err != nil {
		log.Fatalf("[http] 监听失败: %v", err)
	} else {
		_ = probe.Close()
		// 端口确认归本进程后回收上个进程的会话，socket 不会跨进程存活，
		// 残留的 endedAt IS NULL 会一直占用在线人数
		if n, err := sessions.EndAllActive(context.Background()); err != nil {
			log.Printf("[session] 清理残留会话失败: %v", err)
		} else if n > 0 {
			log.Printf("[session] 已回收 %d 条上一个进程残留的在场记录", n)
		}
	}
	// 自描述运行信息，控制台据此发现外部托管的后端
	if err := instance.Write(cfg.ProjectRoot, instance.Info{
		PID:   os.Getpid(),
		Port:  cfg.Port,
		HTTPS: cfg.UseTLS,
		Root:  cfg.ProjectRoot,
	}); err != nil {
		log.Printf("[runtime] 写入 %s 失败（网页控制台将无法发现本进程）: %v", instance.FileName, err)
	}
	defer instance.Remove(cfg.ProjectRoot, os.Getpid())

	errCh := make(chan error, 1)
	go func() {
		var err error
		if cfg.UseTLS {
			err = httpServer.ListenAndServeTLS(certPaths.CertPath, certPaths.KeyPath)
		} else {
			err = httpServer.ListenAndServe()
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	// HTTPS 下 WebView2 会卡在自签证书错误页，额外开只绑 127.0.0.1 的 HTTP 监听给内嵌页，
	// 它属安全上下文；端口由桌面壳经 LOOPBACK_HTTP_PORT 下发，不设则关闭
	var embedServer *http.Server
	if cfg.UseTLS && cfg.LoopbackHTTPPort > 0 {
		embedAddr := net.JoinHostPort("127.0.0.1", strconv.Itoa(cfg.LoopbackHTTPPort))
		embedServer = &http.Server{
			Addr:              embedAddr,
			Handler:           handler,
			ReadHeaderTimeout: 15 * time.Second,
			IdleTimeout:       120 * time.Second,
			ErrorLog:          httpErrorLog(),
		}
		log.Printf("[embed-http] 控制台内嵌网页端监听 http://%s/（仅本机回环，免证书）", embedAddr)
		go func() {
			// 端口被占只记日志，不影响主服务
			if err := embedServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("[embed-http] 监听失败: %v", err)
			}
		}()
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errCh:
		// 监听没跑起来时撤掉运行信息，避免控制台对着死进程做启停
		_ = instance.Remove(cfg.ProjectRoot, os.Getpid())
		log.Fatalf("[http] 监听失败: %v", err)
	case sig := <-stop:
		log.Printf("[shutdown] 收到信号 %s，开始优雅退出", sig)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 先停定时器再落盘，否则落盘期间广播器仍会改内存状态
	stopCleanupScheduler()
	stopCleanup()
	broadcaster.Stop()
	musicBroadcaster.Stop()
	roomSvc.Playback.FlushAllDirty(ctx)
	musicMemory.FlushAllDirty(ctx)

	// 先断开 WHIP 推流会话，再让 /signal 上的会话收到 1012，最后关 HTTP
	whipManager.Close()
	if piikShare != nil {
		// 先让 /signal 上的会话收到 1012 再关 HTTP，反序客户端只会看到连接重置
		_ = piikShare.Close(ctx)
	}

	if embedServer != nil {
		_ = embedServer.Shutdown(ctx)
	}
	if err := httpServer.Shutdown(ctx); err != nil {
		log.Printf("[shutdown] 强制关闭: %v", err)
	}
	log.Printf("[shutdown] 已退出")
}

// hasFlag 判断命令行里是否带某个开关。
func hasFlag(args []string, flag string) bool {
	for _, a := range args {
		if a == flag || strings.HasPrefix(a, flag+"=") {
			return true
		}
	}
	return false
}

// flagValue 取 `--flag value` 或 `--flag=value` 的值。
func flagValue(args []string, flag string) (string, bool) {
	for i, a := range args {
		if a == flag {
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				return args[i+1], true
			}
			return "", false
		}
		if strings.HasPrefix(a, flag+"=") {
			v := strings.TrimPrefix(a, flag+"=")
			return v, v != ""
		}
	}
	return "", false
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}
