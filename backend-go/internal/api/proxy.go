package api

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/netutil"
	"zviewer/backend/internal/proxy"
)

// antileechModules 是需要防盗链代理的数据源模块，一个处理器配多个挂载点，新增源只加一个名字
var antileechModules = []string{"anime", "anisubs", "kazumi", "anich", "cms", "hghub"}

// bilibiliReferer 是 B站 CDN 要求带的 Referer，缺了会 403
const bilibiliReferer = "https://www.bilibili.com"

// bilibiliMediaHostSuffixes 与 Exact 决定该不该加 B站 Referer
//
// 必须按域名列表匹配而非子串：子串匹配会把 URL 中含 mcdn/akamaized 的第三方域名
// 误加 Referer，把正常请求变成假 403
var bilibiliMediaHostSuffixes = []string{
	"bilibili.com",
	"bilivideo.com",
	"hdslb.com",
	"biliimg.com",
	"bstatic.com",
	"mountaintoys.cn",
	"pili-video.com",
	"boss-pgc.com",
}

// akamaized 是共享 CDN，只能精确白名单 B站 的海外边缘节点
var bilibiliMediaHostExact = []string{"upos-hz-mirrorakam.akamaized.net"}

func isBilibiliMediaHost(hostname string) bool {
	host := strings.ToLower(hostname)
	for _, domain := range bilibiliMediaHostSuffixes {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	for _, exact := range bilibiliMediaHostExact {
		if host == exact {
			return true
		}
	}
	return false
}

// allowedImageDomains 是 /proxy-image 的白名单，图片代理免认证，必须收紧
var allowedImageDomains = []string{"bilibili.com", "hdslb.com", "bilivideo.com", "biliimg.com"}

func (s *Server) registerProxyRoutes(mux *http.ServeMux) {
	for _, module := range antileechModules {
		tag := module
		mux.HandleFunc("GET /api/stream/"+module+"/proxy", s.Auth.Require(s.antileechProxy(tag)))
	}
	// 公共图片代理：img 带不了认证头，B站 图床又要求 Referer，所以这个端点必须在鉴权之外
	mux.HandleFunc("GET /api/stream/proxy-image", s.handleStreamImageProxy)
	// 媒体代理：前端 fetch 带凭证（credentials: include），CORS 交给全局中间件反射 Origin，不能用通配
	mux.HandleFunc("GET /api/stream/proxy", s.Auth.Require(s.handleStreamMediaProxy))
}

// handleStreamImageProxy 是 B站 图片代理，仅白名单域名
func (s *Server) handleStreamImageProxy(w http.ResponseWriter, r *http.Request) {
	rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
	if rawURL == "" {
		httpx.BadRequest(w, "缺少 url 参数")
		return
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		httpx.BadRequest(w, "非法的 URL")
		return
	}
	allowed := false
	host := strings.ToLower(parsed.Hostname())
	for _, domain := range allowedImageDomains {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			allowed = true
			break
		}
	}
	if !allowed {
		httpx.Forbidden(w, "仅允许 B站 域名图片")
		return
	}
	proxy.ProxyHTTPUpstream(w, r, proxy.HTTPOptions{
		URL:        rawURL,
		PublicOnly: true,
		ValidateTarget: func(u *url.URL) error {
			for _, domain := range allowedImageDomains {
				host := strings.ToLower(u.Hostname())
				if host == domain || strings.HasSuffix(host, "."+domain) {
					return nil
				}
			}
			return errors.New("仅允许 B站 域名图片")
		},
		Headers: proxy.UpstreamHeaders{Referer: bilibiliReferer},
		// img 不携带凭证，CORS 交给全局中间件反射 Origin
		CORS:               proxy.CORSGlobal,
		DefaultContentType: "image/jpeg",
		CacheControl:       "public, max-age=3600",
		LogTag:             "stream",
		ErrorMessage:       "代理图片失败",
	})
}

// handleStreamMediaProxy 是 B站 CDN 媒体代理
//
// 非 B站 URL（第三方 m3u8 直链）不加 B站 头，错误的 Referer 会让源站直接拒绝
func (s *Server) handleStreamMediaProxy(w http.ResponseWriter, r *http.Request) {
	rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
	if rawURL == "" {
		httpx.BadRequest(w, "缺少 url 参数")
		return
	}
	if netutil.IsInternalServerURL(rawURL) {
		httpx.Forbidden(w, "内网媒体请使用已授权影片或挂载接口")
		return
	}
	headers := proxy.UpstreamHeaders{}
	if parsed, err := url.Parse(rawURL); err == nil && isBilibiliMediaHost(parsed.Hostname()) {
		headers.Referer = bilibiliReferer
		headers.Origin = bilibiliReferer
	}
	// 按后缀定 Content-Type，否则播放器会把 m3u8 与 ts 当 mp4，表现为能加载但播不动
	lower := strings.ToLower(rawURL)
	contentType := "video/mp4"
	cacheControl := "private, max-age=300"
	manifestTTL := time.Duration(0)
	if strings.Contains(lower, ".m3u8") {
		contentType = "application/vnd.apple.mpegurl"
		// 清单不能缓存：直播（Twitch 等 HLS 直播源）的播放器每隔几秒回源拉一次
		// 子清单找新分片，缓存 5 分钟会一直返回同一份旧清单，表现为「播几秒就停、
		// 延迟越积越大」。点播重新拉清单的代价可以忽略。
		cacheControl = "private, no-store"
		// 服务端例外：Twitch 点播清单本身不变，起播时主清单、子清单都要
		// 各自付一次 DoH + TLS + 上游往返（实测 0.4~1.9s）。缓存 30s 后
		// 播放器重试、切清晰度、同房间第二个人点播都能直接命中。
		if proxy.IsVODManifest(rawURL) {
			manifestTTL = 30 * time.Second
		}
	} else if strings.Contains(lower, ".ts") {
		contentType = "video/mp2t"
	}
	proxy.ProxyHTTPUpstream(w, r, proxy.HTTPOptions{
		URL:                rawURL,
		PublicOnly:         true,
		Headers:            headers,
		CORS:               proxy.CORSGlobal,
		DefaultContentType: contentType,
		// 浏览器侧短缓存：B站 签名直链可用次数有限，歌词页背景与音频、seek 回拖、断线续传
		// 都会反复请求同一段字节；private 只给终端浏览器缓存，避免中间代理串号
		CacheControl:     cacheControl,
		ManifestCacheTTL: manifestTTL,
		LogTag:           "stream",
		ErrorMessage:     "代理媒体失败",
	})
}

// antileechProxy 生成防盗链媒体代理处理器
//
// 校验 url → 字面量 SSRF 拦截 → 带客户端声明的 Referer/Origin/UA/Cookie 转发
// 域名解析级的 SSRF 拦截在 proxy 包内逐跳完成（PublicOnly）
func (s *Server) antileechProxy(logTag string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
		if rawURL == "" {
			httpx.BadRequest(w, "缺少 url 参数")
			return
		}

		// 快速拦截字面量内网地址；公网域名解析到内网由 proxy 内逐跳 DNS 校验拦下
		if netutil.IsInternalServerURL(rawURL) {
			httpx.Forbidden(w, "不允许代理内网地址")
			return
		}

		q := r.URL.Query()
		options := proxy.HTTPOptions{
			URL: rawURL,
			Headers: proxy.UpstreamHeaders{
				Referer:   q.Get("referer"),
				Origin:    q.Get("origin"),
				UserAgent: q.Get("userAgent"),
				Cookie:    q.Get("cookie"),
			},
			CORS: proxy.CORSWildcard,
			// 公网数据源：逐跳拒绝内网目标与内网重定向
			// 端点允许客户端自带任意 Cookie/Referer 转发，不设防等于给外部一个探测内网的跳板
			PublicOnly: true,
			// 浏览器媒体缓存 6 分钟，慢源分片 seek 回看直接命中本地缓存；no-transform 由 proxy 自动追加
			CacheControl: "private, max-age=360",
			LogTag:       logTag,
			ErrorMessage: "代理媒体失败",
		}
		if rewriteHLSModules[logTag] {
			// m3u8 里是相对分片地址与带 URI 的标签，不改写的话播放器会去代理域名下找分片
			options.RewriteHLSUri = antileechHLSRewriter(logTag, q)
		}
		proxy.ProxyHTTPUpstream(w, r, options)
	}
}

// rewriteHLSModules 是需要把 m3u8 内每条 URI 改写成同模块代理地址的数据源。
// 其他模块的 m3u8 由前端播放器侧处理，不在这里改，避免改变现有行为
var rewriteHLSModules = map[string]bool{"anich": true}

// antileechHLSRewriter 生成 m3u8 每条 URI 的改写函数：先解析成绝对地址，再包成
// 同模块代理端点，并把原请求的防盗链头参数原样带给子请求（分片、子清单、密钥）
func antileechHLSRewriter(module string, original url.Values) func(uri, playlistURL string) string {
	headerKeys := []string{"referer", "origin", "userAgent", "cookie"}
	return func(uri, playlistURL string) string {
		base, err := url.Parse(playlistURL)
		if err != nil {
			return ""
		}
		target, err := url.Parse(uri)
		if err != nil {
			return ""
		}
		target = base.ResolveReference(target)
		if target.Scheme != "http" && target.Scheme != "https" {
			return ""
		}
		values := url.Values{}
		values.Set("url", target.String())
		for _, key := range headerKeys {
			if value := original.Get(key); value != "" {
				values.Set(key, value)
			}
		}
		return "/api/stream/" + module + "/proxy?" + values.Encode()
	}
}
