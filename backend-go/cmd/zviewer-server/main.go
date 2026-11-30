// Command zviewer-server 是 ZViewer 后端的 Go 实现。
//
// 迁移策略：与 Node 版**共用同一个 SQLite 数据库和同一份 config/**，
// 保留旧表并显式升级播放元数据可空列；两个进程不能同时运行——
// 端口只能二选一（默认都是 3333），避免两边同时写库。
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
	"zviewer/backend/internal/hghub"
	"zviewer/backend/internal/instance"
	"zviewer/backend/internal/kazumi"
	"zviewer/backend/internal/ncm"
	"zviewer/backend/internal/netproxy"
	"zviewer/backend/internal/nms"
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
	"zviewer/backend/internal/updater"
	"zviewer/backend/internal/voicertc"
)

func main() {
	log.SetFlags(log.LstdFlags)
	log.SetPrefix("")

	// `--mcp` 是独立的 MCP stdio 入口（Claude Desktop / Cursor / VS Code 之类客户端用）。
	// 必须放在 config.Load 之前：MCP 不读 .env、不连库、不起服务，缺 JWT 密钥也不该拦它。
	if args := os.Args[1:]; hasFlag(args, "--mcp") {
		os.Exit(runMCP(args))
	}

	// 先定位项目根再读 .env：dotenv 里可能就写着 PROJECT_ROOT / CONFIG_DIR
	root := config.DetectProjectRoot()
	config.LoadDotEnv(root)

	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("[config] %v", err)
	}

	// `--gen-cert` 是独立的证书签发入口：签完即退出，不连库、不起服务。
	// 必须在 db.Open 之前分流——Node 版也是在 bootstrap() 之前判断的。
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

	// `--import-rules` / `--export-rules`：只动规则文件，不连库、不起服务。
	// 刻意放在数据库之前——首次部署时库可能还没初始化，「先导规则」不该
	// 被库结构问题拦住（规则与库本来就无关）。
	if args := os.Args[1:]; hasFlag(args, "--import-rules") || hasFlag(args, "--export-rules") {
		os.Exit(runRulesCLI(args, cfg, os.Stdout, os.Stderr))
	}

	// v4（Node）→ v5（Go）升级收尾：删掉 Node 版专属、Go 版不再使用的文件。
	// 放在最早期（不依赖 DB、不依赖网络），幂等；只有「发布包布局」才做目录级清理，
	// 源码树（.git / frontend/src）一律不碰。清理失败只记日志，不影响启动。
	if cleaned := updater.CleanLegacyArtifacts(cfg.ProjectRoot, cfg.MediaDir, log.Printf); !cleaned.Empty() {
		log.Printf("[cleanup] 已清理 v4 遗留文件 %d 项（约 %.1f MB）：%s",
			len(cleaned.Removed), float64(cleaned.Freed)/(1<<20), strings.Join(cleaned.Removed, ", "))
	}

	// `--init-db` 是唯一的建表入口，只用于空库（新机器 / 新克隆仓库）。
	// 必须走 OpenForInit：此时库里还没有表，Open 的结构校验会直接失败。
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
		// 建完再自检一遍：确保 schema.sql 与 VerifySchema 的口径没有分叉。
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

	// `--upgrade-db` 把 4.x 的老库补到当前结构。这是**显式**动作：启动路径绝不
	// 自动改表，只在这里由用户主动触发一次。必须先于 db.Open 分流——结构不全时
	// Open 会直接拒绝，走不到后面的服务启动。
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
		// 备份名与手工备份保持同一口径：<库文件>.bak-<时间戳>
		backup := cfg.DatabasePath + ".bak-" + time.Now().Format("20060102-150405")
		if _, err := db.UpgradeSchema(ctx, upConn, backup); err != nil {
			fmt.Fprintf(os.Stderr, "  [错误] %v\n", err)
			// 失败可能发生在备份之前（拒绝补某些列），所以只在备份真的存在时提示。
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

	// 版本更新后库的结构可能变了：这里先把结构补到当前版本（备份 + 事务内改表），
	// 否则下面的 db.Open 会因为缺表缺列直接拒绝启动。`DB_AUTO_MIGRATE=0` 可以关掉，
	// 退回「报错并提示手动跑 --upgrade-db」。
	if err := autoMigrateDatabase(cfg); err != nil {
		log.Fatalf("[db] 自动升级数据库结构失败: %v", err)
	}

	conn, err := db.Open(cfg.DatabasePath, cfg.SQLiteWAL)
	if err != nil {
		// 首次启动（库文件不存在）自动初始化：分发版解压即用，不需要用户
		// 先敲一条命令。**只在库不存在时**这么做——库存在但结构不符说明自动
		// 升级没做成（被关掉或失败了），不能悄悄建一套空表盖过去。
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

	// 补建 Go 侧需要的索引（幂等，不改表结构）。放在最早期：后面的
	// 业务查询都假设这些索引已经存在。
	if err := db.EnsureIndexes(context.Background(), conn); err != nil {
		log.Fatalf("[db] %v", err)
	}

	// `--backup-db <目标文件>` 是独立的热备份入口：快照写完即退出，
	// 不启动 HTTP/Socket 服务，也不会动源库。用于 cron / 桌面壳的定时备份。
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

	// 实时层：socket 服务端 → 广播适配器 → 房间业务。
	// 三者是单向依赖（房间层只认接口），所以构造顺序固定，不能调换。
	socketSrv := sio.NewServer(sio.Options{})
	hub := realtime.NewSocketHub(socketSrv)
	// 推流探测器只构造一次：房间 socket 事件与 /api/stream-push 必须拿到
	// 同一个答案，分开构造会让可用性缓存在两边各自漂移。
	streamPush := nms.New(nms.ConfigFromEnv())
	// 媒体服务（RTMP 收流 + HTTP-FLV 分发）默认就由本进程托管：
	// 单文件部署没有外部编排，与 LiveKit 同理。起不来只降级不致命
	// （端口可能被运维自己的 NMS 占着，此时退回「探测外部服务」）。
	if err := streamPush.Start(); err != nil {
		log.Printf("[nms] 推流服务降级为外部探测模式: %v", err)
	}
	// 一起听的播放基线：内存 + DB。isHostOnline 需要核对连接是否还在，
	// 所以要在拿到 Hub 之后再注入一次。
	musicMemory := room.NewMusicMemory(conn)
	musicMemory.SetLogger(log.Default())
	musicMemory.SetHub(hub)
	// 自建媒体面：屏幕共享中继与语音共用**同一个** Media。
	//
	// 共用的意义不是省内存，而是省端口：一个 Media 只有一对 UDP/TCP listener，
	// 语音与共享各建一个就是两对端口。
	var (
		mediaPlane *sfu.Media
		// roomSvc 在这里先声明、稍后赋值：语音控制面要拿它判房主，而它
		// 又要接收语音控制面，构造顺序天然成环。用闭包延迟解引用，
		// 语音真正用到 IsHost 时房间服务早就装配好了。
		roomSvc *room.Service
	)
	// 媒体 TCP 端口为 0 = 不启用（只发生在网页端口恰好是 3337 时，见 config）。
	// 绝不能把它当成「与 UDP 同号」传下去：那会把网页端口绑走，后端自己起不来。
	//
	// 候选里的对外地址是这一层的责任：容器 / NAT 1:1 / FRP 部署下进程只看得见
	// 内网接口，直接下发就是「信令通、画面黑」。显式配了就用配置，没配就探一次。
	mediaPublicIP, publicIPFromConfig := resolveMediaPublicIPOrEmpty(cfg)
	engineOptions := sfu.EngineOptions{
		Port:     cfg.ShareMediaPort,
		PublicIP: mediaPublicIP,
		// 对外端口：路由器 / Docker / FRP 把内部端口映射成外部端口时，
		// 候选里必须写外部端口，否则对端拿到的是一个公网上没人听的端口。
		PublicPort:    cfg.ShareMediaPublicPort,
		PublicTCPPort: cfg.ShareMediaTCPPublicPort,
		// 自动探测到公网地址时仍然保留回环候选：桌面端在本机用 127.0.0.1
		// 打开页面，靠的是回环/局域网候选，不能被公网候选顶掉。
		IncludeLoopback: cfg.ShareMediaPublicIP == "",
		DisableTCP:      cfg.ShareMediaTCPPort == 0,
	}
	if !engineOptions.DisableTCP {
		engineOptions.TCPPort = cfg.ShareMediaTCPPort
	}
	var mediaEngine *sfu.Engine
	if engine, engineErr := sfu.NewEngine(engineOptions); engineErr != nil {
		// 媒体端口不可用：语音报「暂不可用」。屏幕共享的中继也一起没有——
		// 两者共用同一对 UDP/TCP listener（见 piikbridge.SfuOptions）。
		log.Printf("[media] 媒体端口不可用，语音与共享中继均不可用: %v", engineErr)
	} else {
		mediaEngine = engine
		mediaPlane = sfu.NewMedia(sfu.MediaOptions{
			// 传函数而不是快照：公网 IP 变化后新建的语音连接要拿到新候选。
			SettingsFunc: engine.Settings,
		})
		log.Printf("[media] 语音与屏幕共享中继已启用，媒体端口 %s", engine.Describe())
		warnIfRelayOnlyWithoutPublicAddress(cfg, mediaPublicIP)
	}

	// 语音控制面。媒体面没起来时为 nil，/api/voice/status 会报不可用。
	voiceRTC := voicertc.New(voicertc.Deps{
		Media: mediaPlane,
		Emit: func(socketID string, message voicertc.ServerMessage) {
			hub.EmitTo(socketID, voicertc.Event, message)
		},
		IsHost: func(ctx context.Context, socketID, roomID string) (bool, error) {
			if roomSvc == nil {
				// 语音消息不可能早于房间服务构造（事件注册就在它里面）。
				return false, nil
			}
			return roomSvc.IsRoomHost(ctx, socketID, roomID)
		},
		Logger: log.Default(),
	})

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
		NMS:      streamPush,

		VoiceRTC: voiceRTC,
	})

	// Piik 信令桥接层：屏幕共享由 Piik 的 /signal 承载。
	// 起不来不致命但共享不可用——前端会在开播前探能力（GET /api/share/capabilities），
	// 探到 false 就明确报不可用，而不是让人对着一个 503 猜。
	// 自建 STUN：共享与语音的候选不再依赖公共 STUN 的可用性。端口被占只
	// 降级成「只用公共 STUN」，不能让整个后端起不来。
	stunPublicHost := cfg.StunPublicHost
	if stunPublicHost == "" {
		// 探测到的公网 IP 同样要写进 STUN URL：否则浏览器拿到的是容器内网
		// 地址（stun:172.17.0.2:3334），每个候选都白试一次。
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
			// 以前这里会退回本机第一个非回环 IPv4，容器里就是 172.x：
			// 浏览器照它发 Binding 只会白等一轮，日志却写着「已启用」。
			log.Printf("[warn] [stun] 已在 %d/udp 监听，但没有可用的对外地址（%s）：不下发自建 STUN，浏览器将只用公共 STUN；公网部署请配置 SHARE_MEDIA_PUBLIC_IP",
				cfg.StunPort, stunServer.Reason())
		}
		// 端口自检放在 STUN 起来之后：3334/udp 与 3337/tcp 以前从不验证，
		// 「自检通过」只覆盖了 3333/udp，3334 是死的也照样报平安。
		auditMediaPorts(cfg, stunServer, mediaEngine)
	}

	var shareSfu *piikbridge.SfuOptions
	if mediaEngine != nil && cfg.ShareSfuEnabled() {
		// 共享中继复用语音那对 listener：UDP 走 ShareMediaPort，TCP 走
		// ShareMediaTCPPort，不再额外开端口。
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
		// 房间状态跟着主库走，而不是跟着 config/：DATABASE_URL 指到挂载盘时
		// 房间码也该落在那块盘上，否则换台机器起来就是一屋子新房间码。
		StateDir: filepath.Dir(cfg.DatabasePath),
		Sfu:      shareSfu,
		StunURLs: stunServer.URLs(),
	}); bridgeErr != nil {
		log.Printf("[piik] 信令桥接未启用: %v", bridgeErr)
	} else {
		piikShare = bridge
		log.Printf("[piik] 信令已挂载 %s（房间映射：一个 ZViewer 房间一个 Piik 房间码，房间库 %s）",
			piikbridge.SignalPath, filepath.Join(filepath.Dir(cfg.DatabasePath), "piik-rooms.sqlite"))
		// 房间关掉就回收对应的 Piik 房间；映射会同时从磁盘上删掉，
		// 同 ID 房间重开时不会撞上旧房间码。
		roomSvc.OnRoomClosed(func(roomID string) {
			if err := bridge.Release(roomID); err != nil && !errors.Is(err, piikbridge.ErrNoRoom) {
				log.Printf("[piik] 回收房间 %s 失败: %v", roomID, err)
			}
		})
	}

	// 公网地址复查：家宽重新拨号后 IP 会变，只在启动时探一次会让候选继续
	// 指向旧地址，表现是「本来能看，过一会儿又黑屏」。只对自动探测生效——
	// 显式配置了 SHARE_MEDIA_PUBLIC_IP 就说明地址由运维保证，不该被覆盖。
	refreshStop := make(chan struct{})
	defer close(refreshStop)
	go refreshMediaAddress(refreshStop, cfg, mediaEngine, stunServer, publicIPFromConfig, func(urls []string) {
		if piikShare != nil {
			piikShare.SetStunURLs(urls)
		}
	})

	// 流凭证解析器与服务器文件注册表都是多处复用（播放 + 字幕），先构造一次。
	streamResolver := proxy.NewStreamResolver(movies, rooms, mounts)
	// 同一个 B站 服务实例同时给 API 与动漫源（B站番剧源）用：
	// 凭证缓存、WBI 密钥、buvid 都在实例内，分成两份会重复握手。
	biliService := bilibili.NewService(conn)
	filesRegistry := serverfiles.NewRegistry(serverFolders, cfg.UploadsDir)

	// 规则目录兜底：单文件包与 Docker 镜像没有 crawler/ 目录，这里按 CONFIG_DIR
	// 建一个，让「导入规则包就能全网搜片」在三种部署上都成立（GUI 版仍用
	// runtime/crawler，那个目录存在时这里什么都不做）。
	if root, rootErr := crawler.UseDefaultRoot(cfg.ConfigDir); rootErr != nil {
		log.Printf("[crawler] 规则目录不可用，全网搜片将不可用: %v", rootErr)
	} else {
		log.Printf("[crawler] 规则目录=%s", root)
	}

	// HPP 插件源（hghub）的插件目录挂在规则根下面：和规则一样随 CONFIG_DIR
	// 走数据卷，升级容器不丢；规则根都建不出来时退到 CONFIG_DIR 下，宁可插件
	// 库不可用，也不让进程起不来。
	hghubRoot := ""
	if root := crawler.ResolveRoot(); root != "" {
		hghubRoot = filepath.Join(root, "hghub")
	} else if strings.TrimSpace(cfg.ConfigDir) != "" {
		hghubRoot = filepath.Join(cfg.ConfigDir, "crawler", "hghub")
	}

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
		HGHub:         hghub.NewService(hghubRoot, api.LocalVersion(cfg.ProjectRoot)),
		Danmaku:       danmaku.NewService(biliService),
		NCM:           ncm.NewService(conn),
		NMS:           streamPush,
		VoiceRTC:      voiceRTC,
	})

	// 服务器周期心跳：房主掉线后观众端靠它继续推进进度（每 2s 一轮），
	// 顺带每 30s 清理陈旧缓存。必须在开始接客之前启动，否则观众进房后
	// 第一口气要等满一个周期。
	broadcaster := room.NewBroadcaster(roomSvc, log.Default())
	broadcaster.Start()

	// 一起听的服务器心跳：每 2s 广播 music:sync-heartbeat(source='server')，
	// 观众进度唯一权威来源；顺带每 30s 清理陈旧基线缓存。
	musicBroadcaster := room.NewMusicBroadcaster(roomSvc, log.Default())
	musicBroadcaster.Start()

	// 房间清理定时任务：启动即跑一轮，之后每小时删一次长期无人访问的房间。
	// 用可取消的 ctx 而不是空 context：优雅退出时要能停掉。
	cleanupCtx, stopCleanup := context.WithCancel(context.Background())
	stopCleanupScheduler := roomSvc.StartCleanupScheduler(cleanupCtx)

	// HTTPS 模式：证书缺失时自动签一张本机自签证书。
	// 屏幕共享与语音在非安全上下文里会被浏览器禁用，局域网用户靠这张证书
	// 才能用上它们（首次访问需手动信任）。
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

	// 两个监听共用同一个 handler：主监听按配置走 HTTP/HTTPS，
	// 回环 HTTP 监听（见下面 embedServer）只给桌面控制台的内嵌浏览器用。
	handler := server.Handler()
	httpServer := &http.Server{
		Addr:    listenAddr(cfg),
		Handler: handler,
		// 只设读头超时：后续的媒体代理、SSE、长轮询都可能有很长的写持续时间，
		// 设 WriteTimeout 会把大文件转发和实时流直接掐断。
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
		ErrorLog:          httpErrorLog(),
	}

	log.Printf("[start] ZViewer Go 后端 平台=%s 项目根=%s", config.Platform(), cfg.ProjectRoot)
	log.Printf("[start] 数据库=%s (journal=%s)", cfg.DatabasePath, journalLabel(cfg.SQLiteWAL))
	log.Printf("[start] 一起听音乐接口=进程内实现（无外部服务、无子进程）")
	// 出站出口要打出来：番剧源/订阅多数在墙外，用户报「浏览器能开、这里连不上」
	// 时，第一件事就是确认进程到底走的哪个出口。
	log.Printf("[start] 出站网络=%s（番剧源 / 订阅 / 弹幕）", netproxy.Describe())
	log.Printf("[start] 监听 %s", httpServer.Addr)

	// 先试绑一次端口：只有真能监听才登记运行信息。否则端口冲突的第二个实例
	// 会把自己的 PID 写进 .runtime.json，把正在运行的那个实例「顶掉」，
	// 网页控制台就会对着一个起不来的进程做启停。
	if probe, err := net.Listen("tcp", httpServer.Addr); err != nil {
		log.Fatalf("[http] 监听失败: %v", err)
	} else {
		_ = probe.Close()
		// 端口确认归本进程所有之后，再回收上一个进程留下的 session。
		//
		// socket 连接不可能跨越进程存活，这些 endedAt 还是 NULL 的行全是
		// 幽灵。不清的话它们会一直占着房间的在线人数：房间列表显示着早就
		// 离开的人，观众再进就撞「房间观看人数已达上限」。
		if n, err := sessions.EndAllActive(context.Background()); err != nil {
			log.Printf("[session] 清理残留会话失败: %v", err)
		} else if n > 0 {
			log.Printf("[session] 已回收 %d 条上一个进程残留的在场记录", n)
		}
	}
	// 自描述运行信息：不管谁拉起这个进程（start.sh / entrypoint / 手敲 /
	// 控制台），写的是进程自己，控制台据此发现「外部托管」的后端。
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

	// HTTPS 模式下，桌面控制台的内嵌浏览器用自签证书会卡在证书错误页
	// （WebView2 不弹「继续访问」，只显示灰底错误页）。这里额外开一个
	// 只绑 127.0.0.1 的纯 HTTP 监听，内嵌页直接走它：不用信任证书，
	// 而 http://127.0.0.1 本身是浏览器的「潜在可信来源」= 安全上下文，
	// 语音、屏幕共享的权限拿得到。
	// 端口由桌面壳挑空闲口后经 LOOPBACK_HTTP_PORT 下发；源码运行时不设即关闭。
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
			// 这个监听是锦上添花：端口万一被占，只记一条日志，不影响主服务。
			if err := embedServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("[embed-http] 监听失败: %v", err)
			}
		}()
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	select {
	case err := <-errCh:
		// 监听没跑起来：立刻撤掉运行信息，别让控制台对着一个死进程做启停。
		_ = instance.Remove(cfg.ProjectRoot, os.Getpid())
		log.Fatalf("[http] 监听失败: %v", err)
	case sig := <-stop:
		log.Printf("[shutdown] 收到信号 %s，开始优雅退出", sig)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 先停定时器再落盘：广播器不停的话，落盘期间还会继续改内存状态，
	// 刚写进 DB 的那份立刻就旧了。
	stopCleanupScheduler()
	stopCleanup()
	// 媒体服务随进程退出：先断推流/拉流连接，再关 HTTP。
	_ = streamPush.Close(ctx)
	broadcaster.Stop()
	musicBroadcaster.Stop()
	roomSvc.Playback.FlushAllDirty(ctx)
	musicMemory.FlushAllDirty(ctx)

	if piikShare != nil {
		// 先让 /signal 上的会话收到 1012，再关 HTTP：反过来的话客户端只会看到连接被重置。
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
