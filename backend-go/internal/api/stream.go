package api

import (
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"time"

	"zviewer/backend/internal/auth"
	"zviewer/backend/internal/bilibili"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/store"
)

// registerStreamRoutes 挂载 /api/stream 下的解析端点
func (s *Server) registerStreamRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/stream/resolve-bilibili", s.Auth.Require(s.handleResolveBilibili))
	// 直播取流是独立端点，返回 JSON，不走 NDJSON 进度流
	mux.HandleFunc("GET /api/stream/resolve-bilibili-live", s.Auth.Require(s.handleResolveBilibiliLive))
	// Twitch 直播：同样返回 JSON。取流地址是 usher 主清单，浏览器跨域必败，
	// 前端会按源类型包服务器代理或本地 CLI
	mux.HandleFunc("GET /api/stream/resolve-twitch-live", s.Auth.Require(s.handleResolveTwitchLive))
	// Twitch 频道搜索与往期直播：给「添加影片」的搜索弹窗用
	mux.HandleFunc("GET /api/stream/twitch/search", s.Auth.Require(s.handleTwitchSearch))
	mux.HandleFunc("GET /api/stream/twitch/vods", s.Auth.Require(s.handleTwitchVODs))
}

// ndjsonWriter 逐行写 NDJSON 并 flush
//
// 不设 Connection / Transfer-Encoding：hop-by-hop 头由 HTTP 服务器管，手写会和反向代理冲突
type ndjsonWriter struct {
	w       http.ResponseWriter
	flusher http.Flusher
}

func newNDJSONWriter(w http.ResponseWriter) *ndjsonWriter {
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	flusher, _ := w.(http.Flusher)
	return &ndjsonWriter{w: w, flusher: flusher}
}

func (n *ndjsonWriter) send(payload any) {
	line, err := json.Marshal(payload)
	if err != nil {
		log.Printf("[bilibili] NDJSON 序列化失败: %v", err)
		return
	}
	line = append(line, '\n')
	if _, err := n.w.Write(line); err != nil {
		return
	}
	if n.flusher != nil {
		n.flusher.Flush()
	}
}

func (n *ndjsonWriter) fail(message, code string) {
	n.send(map[string]any{"success": false, "status": "error", "message": message, "code": code})
}

// resolveProgressMessage 是进度行
type resolveProgressMessage struct {
	Status  string `json:"status"`
	Step    string `json:"step,omitempty"`
	Message string `json:"message,omitempty"`
}

// resolveDoneMessage 是结果行，带成功标记与解析结果全部字段
type resolveDoneMessage struct {
	Success bool   `json:"success"`
	Status  string `json:"status"`
	*bilibili.ResolveResult
}

// handleResolveBilibili 解析 B站 视频或番剧的播放地址
//
// 输出走 NDJSON：解析要 4~8 秒，逐行推进度让前端能显示「正在选择可用 CDN...」
func (s *Server) handleResolveBilibili(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	rawURL := query.Get("url")
	if rawURL == "" {
		httpx.BadRequest(w, "缺少视频链接")
		return
	}

	claims := auth.ClaimsFrom(r.Context())
	var requesterID int64
	if claims != nil {
		requesterID = claims.UserID
	}

	// Reject unapproved movie access before any upstream request or credential lookup
	var sharedMovie *store.Movie
	if _, supplied := query["movieId"]; supplied {
		var ok bool
		sharedMovie, ok = s.requireMovieReadAccess(w, r)
		if !ok {
			return
		}
	}
	// 短链展开：b23.tv 分享链接先 302 展开，BV 识别与 ?p=N 才能生效
	expanded := bilibili.ExpandShortLink(r.Context(), rawURL)

	// 先校验链接，流式输出开始后状态码就改不了了
	if bilibili.ExtractBvid(expanded) == "" && bilibili.ExtractBangumiID(expanded) == nil {
		httpx.BadRequest(w, "无法解析 B站 视频/番剧链接")
		return
	}

	qn := 0
	if v := query.Get("qn"); v != "" {
		if parsed, err := strconv.Atoi(v); err == nil {
			qn = parsed
		}
	}
	codec := query.Get("codec")
	page := 0
	if v := query.Get("page"); v != "" {
		if parsed, err := strconv.Atoi(v); err == nil {
			page = parsed
		}
	}
	preferMp4Param := query.Get("preferMp4") == "true" || query.Get("preferMp4") == "1"
	var cid int64
	if rawCID := query.Get("cid"); rawCID != "" {
		var err error
		cid, err = strconv.ParseInt(rawCID, 10, 64)
		if err != nil || cid <= 0 {
			httpx.BadRequest(w, "分P CID 无效")
			return
		}
	}
	forceDashParam := query.Get("forceDash") == "true" || query.Get("forceDash") == "1"

	// 服务器端禁用 DASH 时强制 MP4 并禁止 forceDash，只影响服务器端解析，CLI 代理走独立端点
	dashDisabled := false
	if s.Settings != nil {
		if settings, err := s.Settings.Get(r.Context()); err == nil {
			dashDisabled = settings.DashDisabled
		}
	}
	preferMp4 := dashDisabled || preferMp4Param
	forceDash := !dashDisabled && forceDashParam

	// 解析身份默认是请求者自己；带 movieId 时改用房主的 Cookie，
	// 观众才能拿到与房主一致的解析结果（房主是大会员时才有完整会员）
	cookieOwnerID := requesterID
	if sharedMovie != nil {
		if !s.bilibiliMovieMatches(r.Context(), sharedMovie, expanded) {
			httpx.FailWithCode(w, http.StatusBadRequest, "请求资源不属于当前影片", "MOVIE_RESOURCE_MISMATCH")
			return
		}
		sharedRoom, err := s.Rooms.FindByRoomID(r.Context(), sharedMovie.RoomID)
		if err != nil {
			httpx.InternalError(w, "解析影片房主", err)
			return
		}
		// A guest-owned room has no stored Bilibili identity, so resolve anonymously
		cookieOwnerID = 0
		if sharedRoom.OwnerUserID != nil {
			cookieOwnerID = *sharedRoom.OwnerUserID
		}
	}

	cookie := ""
	if s.Bilibili != nil && cookieOwnerID > 0 {
		cookie = s.Bilibili.Creds.GetCookie(r.Context(), strconv.FormatInt(cookieOwnerID, 10))
	}

	// cliHost 标记观众本地 CLI 选择「房主直链」，只用于校验管理员开关与房主的 B站 身份
	// CLI 不持有 ZViewer 登录态，解析由前端带观众身份发起
	// skipCdnCheck：媒体流由观众本机从 CDN 拉取，机房侧连通性探测会误判并降级成 MP4
	cliHost := query.Get("cliHost") == "1" || query.Get("cliHost") == "true"
	skipCdnCheck := query.Get("skipCdnCheck") == "1" || query.Get("skipCdnCheck") == "true"
	if cliHost {
		if sharedMovie == nil {
			httpx.FailWithCode(w, http.StatusBadRequest, "CLI 房主解析必须指定影片", "CLI_HOST_RESOLVE_REQUIRES_MOVIE")
			return
		}
		if !s.cliPrefs().AllowHostResolveForCli {
			httpx.FailWithCode(w, http.StatusForbidden, "管理员已关闭「CLI 使用房主身份解析」", "CLI_HOST_RESOLVE_DISABLED")
			return
		}
		if cookie == "" {
			httpx.FailWithCode(w, http.StatusBadRequest, "房主尚未绑定 B站 账号，无法提供直链", "HOST_NO_BILIBILI_ACCOUNT")
			return
		}
	}

	ownerLabel := "self"
	if cookieOwnerID != requesterID {
		ownerLabel = "host(" + strconv.FormatInt(cookieOwnerID, 10) + ")"
	}
	started := time.Now()
	log.Printf("[bilibili] resolve-bilibili start preferMp4=%t forceDash=%t cliHost=%t qn=%d cookie=%t cookieOwner=%s url=%s",
		preferMp4, forceDash, cliHost, qn, cookie != "", ownerLabel, truncate(expanded, 60))

	writer := newNDJSONWriter(w)
	result, err := s.Bilibili.Resolve(r.Context(), bilibili.ResolveOptions{
		URL:    expanded,
		Cookie: cookie,
		Qn:     qn,
		Codec:  codec,
		Page:   page,
		Cid:    cid,
		OnProgress: func(msg bilibili.ResolveProgress) {
			writer.send(resolveProgressMessage{Status: msg.Status, Step: msg.Step, Message: msg.Message})
		},
		PreferMp4:    preferMp4,
		ForceDash:    forceDash,
		SkipCdnCheck: skipCdnCheck,
	})
	if err != nil {
		log.Printf("[bilibili] resolve-bilibili error: %v", err)
		code, message := bilibili.NormalizeResolveError(err)
		writer.fail(message, code)
		return
	}

	log.Printf("[bilibili] resolve-bilibili done format=%s qn=%d %s url=%s",
		result.Format, result.CurrentQn, time.Since(started).Round(time.Millisecond), truncate(expanded, 60))

	writer.send(resolveDoneMessage{Success: true, Status: "done", ResolveResult: result})
}

func truncate(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	return s[:limit]
}
