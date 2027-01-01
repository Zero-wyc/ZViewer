// Package api 组装 HTTP 路由
//
// 装配顺序：中间件 → API → 健康检查 → 静态资源 → SPA 回退，顺序即行为
package api

import (
	"database/sql"
	"fmt"
	"log"
	"net/http"
	"runtime/debug"
	"strings"
	"time"

	"zviewer/backend/internal/anich"
	"zviewer/backend/internal/anime"
	"zviewer/backend/internal/anisubs"
	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/bilibili"
	"zviewer/backend/internal/cms"
	"zviewer/backend/internal/config"
	"zviewer/backend/internal/danmaku"
	"zviewer/backend/internal/easytier"
	"zviewer/backend/internal/ftp"
	"zviewer/backend/internal/hghub"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/kazumi"
	"zviewer/backend/internal/ncm"
	"zviewer/backend/internal/openlist"
	"zviewer/backend/internal/proxy"
	"zviewer/backend/internal/ratelimit"
	"zviewer/backend/internal/realtime"
	"zviewer/backend/internal/room"
	"zviewer/backend/internal/serverfiles"
	"zviewer/backend/internal/share/piikbridge"
	"zviewer/backend/internal/sio"
	"zviewer/backend/internal/store"
	"zviewer/backend/internal/subtitle"
	"zviewer/backend/internal/ttlcache"
	"zviewer/backend/internal/twitch"
	"zviewer/backend/internal/updater"
	"zviewer/backend/internal/voicertc"
	"zviewer/backend/internal/webdav"
	"zviewer/backend/internal/whip"
)

// Deps 是 Server 的依赖集合，由 main 注入，便于测试替换
type Deps struct {
	Cfg      *config.Config
	DB       *sql.DB
	Users    *store.Users
	Settings *store.Settings
	Audit    *store.Audit
	Movies   *store.Movies
	Rooms    *store.Rooms
	Sessions *store.Sessions
	Mounts   *store.Mounts
	Tracks   *store.Tracks
	Metas    *store.Metas
	// Bus 是房间事件广播器，生产由 realtime.SocketHub 实现
	// 未注入时退化为 realtime.Noop，只服务最小装配与单测
	Bus realtime.Bus
	// Stream 是影片流凭证解析器，/api/<source>/stream 共用
	Stream *proxy.StreamResolver
	// OpenList 是 AList 客户端，内含 token 与 raw_url 三层缓存
	OpenList *openlist.Client
	Tokens   *auth.Manager
	Auth     *auth.Authenticator
	// Bilibili 是 B站 解析服务
	Bilibili *bilibili.Service
	// Twitch 是 Twitch 直播解析客户端（GQL 取流，出站走 netproxy）
	Twitch *twitch.Client
	// RoomSvc 是房间实时业务，管生命周期、会话与运行时状态
	RoomSvc *room.Service
	// ServerFolders 是服务器文件管理的自定义根目录表
	ServerFolders *store.ServerFolders
	// Files 是服务器文件的根目录注册表，含 30s TTL 缓存与路径安全解析
	Files *serverfiles.Registry
	// Subtitles 是字幕取数服务：搜索、浏览、加载、Emby 内嵌轨道
	Subtitles *subtitle.Service
	// CMS 是 CMS 采集源注册表，TVBox 配置映射到苹果 CMS 站点
	CMS *cms.Service
	// Anime 是动漫源注册表：B站番剧、RSS、第三方 HTTP 源
	Anime *anime.Service
	// AniSubs 是 ani-subs 订阅源注册表：web-selector 抓站 + RSS
	AniSubs *anisubs.Service
	// Kazumi 是 Kazumi 规则源注册表：XPath 抓站 + API 规则
	Kazumi *kazumi.Service
	// AniCh 是 AniCh 番剧源：protobuf 响应 + 动态配置
	AniCh *anich.Service
	// HGHub 是 HPP 插件源，第三方 .js 插件，与三个内置源并列
	HGHub *hghub.Service
	// Danmaku 是多源弹幕注册表：B站视频与番剧、巴哈姆特、弹弹play
	Danmaku *danmaku.Service
	// NCM 是一起听的网易云服务：凭证、转发、音质降级链、音频流
	NCM *ncm.Service
	// Updater 是网页端一键更新：GitHub Releases + 平台更新脚本
	Updater *updater.Service
	// VoiceRTC 是语音控制面（自建 SFU），为 nil 时 /api/voice/status 报不可用
	VoiceRTC *voicertc.Service
	// Whip 是 OBS WHIP 推流管理器，负责下发推流地址与令牌，并挂载 /whip 端点
	Whip *whip.Manager
	// Socket 是 Socket.IO 服务端，为 nil 时不挂载实时层，REST 仍可用
	Socket *sio.Server
	// PiikShare 是 Piik 信令桥接层，为 nil 时 /signal 与凭证端点报不可用
	PiikShare *piikbridge.Bridge
	// Easytier 是桌面端上报的 EasyTier 组网提示，供 CLI 注册后自动直连
	Easytier *easytier.Store
}

// Server 持有路由所需的全部依赖
type Server struct {
	Deps

	// passwordLimiter 是改密端点限流器，每用户 1 分钟 3 次
	// 放进程内存即可：单机部署，重启后计数清零只会放宽限制
	passwordLimiter *ratelimit.Limiter

	// WebDAV 两级缓存：属性 30s（seek 时不重复 PROPFIND）、目录 60s
	webdavStats *webdav.StatCache
	webdavDirs  *webdav.DirCache
	// OpenList 目录缓存 60s，浏览界面反复进出、翻页时免重复打上游 AList API
	openListDirs *ttlcache.Cache[*openlist.DirListing]

	// FTP 两级缓存：stat 30s（seek 时不重复登录+SIZE）、目录 60s
	ftpStats *ftp.StatCache
	ftpDirs  *ftp.DirCache
	// ftpTickets 是临时 FTP 连接的播放票据，凭证不进播放 URL
	ftpTickets *ftpTickets

	// 直链实时解析：5 分钟 TTL 缓存 + 单飞去重
	directResolveState
}

// New 构造 Server
func New(deps Deps) *Server {
	if deps.Bus == nil {
		// 没有实时层时退化为丢弃事件，handler 不会撞上 nil 接口
		deps.Bus = realtime.Noop{}
	}
	// 更新器要项目根定位更新包落点，main 不显式注入时默认按配置构造
	// 必须在拷贝进 Server 之前完成
	if deps.Updater == nil {
		deps.Updater = updater.New(deps.Cfg.ProjectRoot, deps.Settings)
	}
	if deps.OpenList == nil {
		// 客户端自带 token 与 raw_url 缓存，全进程共用一个实例，单测不必显式注入
		deps.OpenList = openlist.NewClient()
	}
	if deps.Easytier == nil {
		// 未显式注入时也要有可用实例：桌面端上报和 CLI 下发必须看到同一份状态
		deps.Easytier = easytier.NewStore()
	}
	s := &Server{
		Deps: deps,

		passwordLimiter: ratelimit.New(3, time.Minute),
		webdavStats:     webdav.NewStatCache(),
		webdavDirs:      webdav.NewDirCache(),
		openListDirs:    ttlcache.New[*openlist.DirListing](60_000, 300),
		ftpStats:        ftp.NewStatCache(),
		ftpDirs:         ftp.NewDirCache(),
		ftpTickets:      newFTPTickets(),
		directResolveState: directResolveState{
			directCache:    make(map[string]directResolveCacheEntry, 16),
			directInflight: make(map[string]*directResolveCall, 4),
		},
	}
	// 房间层要按房间读影片 DTO，DTO 定义在 api 包，只能反向注入
	if deps.RoomSvc != nil {
		deps.RoomSvc.SetEasytier(deps.Easytier)
		deps.RoomSvc.SetMovieLister(s.movieList)
		// 模型库落在 uploads 目录，room 包不感知磁盘布局
		deps.RoomSvc.SetLive2DModelChecker(s.live2DModelExists)
	}
	// 老布局 live2d/<roomId>/<modelId>/ 会被列表整批跳过，启动时搬平一次
	s.migrateLegacyLive2DModels()
	// 老模型缺缩略图，由这条后台任务补齐；一张 4096² 贴图解一次要几百毫秒，同步做会拖住启动
	go s.warmLive2DThumbs()
	return s
}

// Handler 返回完整可用的 http.Handler
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	s.registerAuthRoutes(mux)
	s.registerProfileRoutes(mux)
	s.registerProxyRoutes(mux)
	s.registerMovieRoutes(mux)
	s.registerRoomRoutes(mux)
	// Live2D 模型库的上传、列表、删除，与实时同步的 live2d-* 事件配套
	s.registerLive2DModelRoutes(mux)
	s.registerWebDAVRoutes(mux)
	s.registerFTPRoutes(mux)
	s.registerEmbyRoutes(mux)
	s.registerMountStreamRoutes(mux)
	s.registerOpenListMountRoutes(mux)
	s.registerStreamRoutes(mux)
	s.registerBilibiliExtraRoutes(mux)
	s.registerBilibiliAccountRoutes(mux)
	s.registerBilibiliBrowseRoutes(mux)
	s.registerServerFilesRoutes(mux)
	s.registerDirectResolveRoutes(mux)
	s.registerStatsRoutes(mux)
	s.registerClientLogRoutes(mux)
	s.registerCLIRoutes(mux)
	s.registerAdminRoutes(mux)
	s.registerSubtitleRoutes(mux)
	s.registerCMSRoutes(mux)
	s.registerAnimeRoutes(mux)
	s.registerAniSubsRoutes(mux)
	s.registerKazumiRoutes(mux)
	s.registerAnichRoutes(mux)
	s.registerHghubRoutes(mux)
	s.registerDanmakuRoutes(mux)
	s.registerMusicRoutes(mux)
	// 桌面壳（Windows 控制台）：能力探测与评论独立窗拉起
	s.registerDesktopWindowRoutes(mux)
	// 桌面壳上报 EasyTier 组网状态，供 CLI 收到提示后自动入网直连
	s.registerEasytierRoutes(mux)
	s.registerUpdaterRoutes(mux)
	s.registerVoiceRoutes(mux)
	// 爬虫引擎代理：网页端经此转发本机桌面引擎，无引擎时返回 503
	s.registerCrawlerRoutes(mux)
	s.registerPiikShareRoutes(mux)
	s.registerPiikVoiceRoutes(mux)
	// 推流（OBS WHIP）：REST 下发配置，/whip 端点必须注册在 SPA 回退之前
	s.registerStreamPushRoutes(mux)
	if s.Whip != nil {
		s.Whip.Register(mux)
	}
	s.registerSocketRoutes(mux)
	mux.HandleFunc("GET /health", s.handleHealth)

	// 头像静态资源无需鉴权，URL 公开访问
	mux.Handle("/uploads/avatars/", s.avatarsHandler())
	// Live2D 模型同样公开，观众与游客都要加载；目录名带随机后缀
	mux.Handle("/uploads/live2d/", s.live2dModelsHandler())
	// 前端产物与 SPA 回退
	mux.Handle("/", s.spaHandler())

	// 中间件：由外向内 = 恢复 → 日志 → CORS → gzip 压缩 → 路由
	return s.recoverer(s.requestLogger(s.cors(s.gzipResponses(mux))))
}

// recoverer 兜住 panic，单个请求出错不打挂整个进程
func (s *Server) recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				log.Printf("[panic] %s %s: %v\n%s", r.Method, r.URL.Path, rec, debug.Stack())
				httpx.InternalError(w, "panic", nil)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// requestLogger 记录 /api/ 请求的方法、状态、体积与耗时，跳过 /health 与 /uploads/
func (s *Server) requestLogger(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" || strings.HasPrefix(r.URL.Path, "/uploads/") {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		// status 留 0 由第一次 WriteHeader 决定，未显式写头时按隐式 200 记录
		// 预置成 200 会把所有错误响应都记成 200，排查时会被带偏
		rec := &statusRecorder{ResponseWriter: w}
		next.ServeHTTP(rec, r)
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			return
		}
		size := "-"
		if rec.bytes > 0 {
			size = humanSize(rec.bytes)
		}
		status := rec.status
		if status == 0 {
			status = http.StatusOK
		}
		log.Printf("[req] %s %d %s %s %s", r.Method, status, size, time.Since(start).Round(time.Millisecond), r.URL.Path)
	})
}

// cors 按 CORS_ORIGIN 配置下发跨域头
//
// credentials=true 时不能返回 "*"，必须反射请求的 Origin，否则浏览器拒绝携带 cookie
func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && !s.Cfg.CORS.Disabled {
			if s.Cfg.CORS.AllowAll || containsFold(s.Cfg.CORS.Origins, origin) {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges")
				w.Header().Add("Vary", "Origin")
				if r.Method == http.MethodOptions {
					w.Header().Set("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE")
					if reqHeaders := r.Header.Get("Access-Control-Request-Headers"); reqHeaders != "" {
						w.Header().Set("Access-Control-Allow-Headers", reqHeaders)
					}
					w.WriteHeader(http.StatusNoContent)
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

// statusRecorder 记录状态码与已写字节数，供访问日志使用
type statusRecorder struct {
	http.ResponseWriter
	status int
	bytes  int
}

func (r *statusRecorder) WriteHeader(code int) {
	if r.status == 0 {
		r.status = code
	}
	r.ResponseWriter.WriteHeader(code)
}

// Unwrap 让 http.ResponseController 能穿透到真实 ResponseWriter
//
// 代理与 SSE 依赖 SetWriteDeadline、Flush，找不到 Unwrap 会直接报 unsupported
func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func (r *statusRecorder) Write(p []byte) (int, error) {
	n, err := r.ResponseWriter.Write(p)
	r.bytes += n
	return n, err
}

// Flush 透传，避免流式响应（代理、SSE）被包装层缓冲
func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func containsFold(list []string, target string) bool {
	for _, item := range list {
		if strings.EqualFold(item, target) {
			return true
		}
	}
	return false
}

func humanSize(bytes int) string {
	const mb = 1024 * 1024
	if bytes < mb {
		return fmt.Sprintf("%.1fKB", float64(bytes)/1024)
	}
	return fmt.Sprintf("%.2fMB", float64(bytes)/mb)
}
