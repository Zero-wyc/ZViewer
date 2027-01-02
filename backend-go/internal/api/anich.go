package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"

	"zviewer/backend/internal/anich"
	"zviewer/backend/internal/httpx"
	"zviewer/backend/internal/ttlcache"
)

// AniCh 数据源路由，挂载在 /api/stream/anich；/proxy 由 proxy.go 按 antileechModules 注册

const anichResolveTTLMs = 6 * 60 * 1000
const anichResolveCacheSize = 500

var anichResolveCache = ttlcache.New[*anich.PlaybackURL](anichResolveTTLMs, anichResolveCacheSize)

func (s *Server) registerAnichRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/stream/anich/sources", s.Auth.Require(s.handleAnichSources))
	mux.HandleFunc("GET /api/stream/anich/search", s.Auth.Require(s.handleAnichSearch))
	mux.HandleFunc("GET /api/stream/anich/episodes", s.Auth.Require(s.handleAnichEpisodes))
	mux.HandleFunc("POST /api/stream/anich/lines", s.Auth.Require(s.handleAnichLines))
	mux.HandleFunc("POST /api/stream/anich/resolve", s.Auth.Require(s.handleAnichResolve))
	mux.HandleFunc("GET /api/stream/anich/applink", s.Auth.Require(s.handleAnichApplink))
	mux.HandleFunc("GET /api/stream/anich/torrents", s.Auth.Require(s.handleAnichTorrents))
}

func (s *Server) handleAnichSources(w http.ResponseWriter, r *http.Request) {
	sources, err := s.AniCh.List(r.Context())
	if err != nil {
		log.Printf("[anich] list sources error: %v", err)
		httpx.Fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	httpx.OK(w, map[string]any{"success": true, "sources": sources})
}

func (s *Server) anichProvider(w http.ResponseWriter, r *http.Request, raw string) anich.Provider {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 source 参数")
		return nil
	}
	provider, err := s.AniCh.Get(r.Context(), trimmed)
	if err != nil {
		log.Printf("[anich] get provider error: %v", err)
		httpx.Fail(w, http.StatusInternalServerError, err.Error())
		return nil
	}
	if provider == nil {
		httpx.Fail(w, http.StatusBadRequest, "未知的数据源")
		return nil
	}
	return provider
}

func (s *Server) handleAnichSearch(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	source := strings.TrimSpace(query.Get("source"))
	if source == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 source 参数")
		return
	}
	keyword := strings.TrimSpace(query.Get("keyword"))
	if keyword == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 keyword 参数")
		return
	}
	provider := s.anichProvider(w, r, source)
	if provider == nil {
		return
	}

	results, err := provider.Search(r.Context(), keyword)
	if err != nil {
		log.Printf("[anich] search error: %v", err)
		httpx.Fail(w, http.StatusBadGateway, err.Error())
		return
	}
	if results == nil {
		results = []anich.SearchResult{}
	}
	httpx.OK(w, map[string]any{"success": true, "results": results})
}

func (s *Server) handleAnichEpisodes(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	source := strings.TrimSpace(query.Get("source"))
	if source == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 source 参数")
		return
	}
	identifier := strings.TrimSpace(query.Get("identifier"))
	if identifier == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 identifier 参数")
		return
	}
	provider := s.anichProvider(w, r, source)
	if provider == nil {
		return
	}

	episodes, err := provider.Episodes(r.Context(), identifier)
	if err != nil {
		if errors.Is(err, anich.ErrInvalidIdentifier) {
			httpx.Fail(w, http.StatusBadRequest, err.Error())
			return
		}
		log.Printf("[anich] episodes error: %v", err)
		httpx.Fail(w, http.StatusBadGateway, err.Error())
		return
	}
	if episodes == nil {
		episodes = []anich.Episode{}
	}
	httpx.OK(w, map[string]any{"success": true, "episodes": episodes})
}

// errAnichUnresolvable 上游有响应但没有可用线路时的哨兵错误，映射成 404
var errAnichUnresolvable = errors.New("无法解析播放地址")

// handleAnichLines 返回某集排序去重后的可选播放线路，供播放列表影片卡片选择线路
func (s *Server) handleAnichLines(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Source  any             `json:"source"`
		Episode json.RawMessage `json:"episode"`
	}
	_ = httpx.DecodeJSON(r, &body)

	source, _ := body.Source.(string)
	if strings.TrimSpace(source) == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 source 参数")
		return
	}
	rawEpisode, ok := decodeEpisodeObject(body.Episode)
	if !ok {
		httpx.Fail(w, http.StatusBadRequest, "缺少 episode 参数")
		return
	}
	provider := s.anichProvider(w, r, source)
	if provider == nil {
		return
	}

	id, title, episodeNumber, params := normalizeEpisodeFields(rawEpisode)
	episode := anich.Episode{
		ID:             id,
		Title:          title,
		EpisodeNumber:  episodeNumber,
		PlaybackParams: params,
	}
	lines, err := provider.Lines(r.Context(), episode)
	if err != nil {
		if errors.Is(err, anich.ErrNoPlayableURL) {
			httpx.Fail(w, http.StatusNotFound, "无法解析播放地址")
			return
		}
		if errors.Is(err, anich.ErrMissingPlaybackParams) {
			httpx.Fail(w, http.StatusBadRequest, "缺少播放参数")
			return
		}
		log.Printf("[anich] lines error: %v", err)
		httpx.Fail(w, http.StatusBadGateway, err.Error())
		return
	}
	if lines == nil {
		lines = []anich.VodLineInfo{}
	}
	httpx.OK(w, map[string]any{"success": true, "lines": lines})
}

func (s *Server) handleAnichResolve(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Source  any             `json:"source"`
		Episode json.RawMessage `json:"episode"`
		// LineID 可选：手动选中的线路 ID，缺省自动挑选最优可达线路
		LineID string `json:"lineId"`
	}
	_ = httpx.DecodeJSON(r, &body)

	source, _ := body.Source.(string)
	if strings.TrimSpace(source) == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 source 参数")
		return
	}
	rawEpisode, ok := decodeEpisodeObject(body.Episode)
	if !ok {
		httpx.Fail(w, http.StatusBadRequest, "缺少 episode 参数")
		return
	}
	provider := s.anichProvider(w, r, source)
	if provider == nil {
		return
	}

	id, title, episodeNumber, params := normalizeEpisodeFields(rawEpisode)
	if lineID := strings.TrimSpace(body.LineID); lineID != "" {
		// 复制一份再注入，避免改动请求体原始 map
		copied := make(map[string]any, len(params)+1)
		for key, value := range params {
			copied[key] = value
		}
		copied["lineId"] = lineID
		params = copied
	}
	episode := anich.Episode{
		ID:             id,
		Title:          title,
		EpisodeNumber:  episodeNumber,
		PlaybackParams: params,
	}

	// 缓存键只看 bangumiId + episode：同一集换标题不重新解析
	cacheKey := strings.TrimSpace(source) + "|" + anichPlaybackCacheKey(params)
	result, err := anichResolveCache.Run(cacheKey, func() (*anich.PlaybackURL, error) {
		resolved, err := provider.PlaybackURL(r.Context(), episode)
		if err != nil {
			if errors.Is(err, anich.ErrNoPlayableURL) {
				return nil, errAnichUnresolvable
			}
			return nil, err
		}
		if resolved == nil {
			return nil, errAnichUnresolvable
		}
		return resolved, nil
	})
	if err != nil {
		if errors.Is(err, errAnichUnresolvable) {
			httpx.Fail(w, http.StatusNotFound, "无法解析播放地址")
			return
		}
		if errors.Is(err, anich.ErrMissingPlaybackParams) {
			httpx.Fail(w, http.StatusBadRequest, "缺少播放参数")
			return
		}
		log.Printf("[anich] resolve error: %v", err)
		httpx.Fail(w, http.StatusBadGateway, err.Error())
		return
	}

	httpx.OK(w, anisubsResolveResponse{
		Success: true,
		URL:     result.URL,
		Headers: result.Headers,
		Format:  result.Format,
	})
}

func anichPlaybackCacheKey(params map[string]any) string {
	bangumiID, _ := anich.ParamUint32(params, "bangumiId")
	episode, _ := anich.ParamUint32(params, "episode")
	key := fmt.Sprintf("%d:%d", bangumiID, episode)
	// 手动选线路与自动解析各缓存各的，避免切线路命中旧线路缓存
	if lineID := anich.ParamString(params, "lineId"); lineID != "" {
		key += "|" + lineID
	}
	return key
}

// handleAnichApplink 用外部站点 ID 反查 AniCh 番剧（或返回搜索建议）
func (s *Server) handleAnichApplink(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	site := strings.TrimSpace(query.Get("site"))
	if site == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 site 参数")
		return
	}
	id := strings.TrimSpace(query.Get("id"))
	if id == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 id 参数")
		return
	}
	result, err := s.AniCh.ResolveApplink(r.Context(), site, id)
	if err != nil {
		log.Printf("[anich] applink error: %v", err)
		httpx.Fail(w, http.StatusBadGateway, err.Error())
		return
	}
	httpx.OK(w, map[string]any{"success": true, "result": result})
}

// handleAnichTorrents 搜索 BT 资源（配置里的 torrentSearchApi）
func (s *Server) handleAnichTorrents(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	keyword := strings.TrimSpace(query.Get("keyword"))
	if keyword == "" {
		httpx.Fail(w, http.StatusBadRequest, "缺少 keyword 参数")
		return
	}
	subgroup, ok := parseAnichOptionalInt(query.Get("subgroup"))
	if !ok {
		httpx.Fail(w, http.StatusBadRequest, "subgroup 参数非法")
		return
	}
	typ, ok := parseAnichOptionalInt(query.Get("type"))
	if !ok {
		httpx.Fail(w, http.StatusBadRequest, "type 参数非法")
		return
	}
	result, err := s.AniCh.SearchTorrents(r.Context(), keyword, subgroup, typ)
	if err != nil {
		log.Printf("[anich] torrent search error: %v", err)
		httpx.Fail(w, http.StatusBadGateway, err.Error())
		return
	}
	httpx.OK(w, map[string]any{
		"success":   true,
		"hasMore":   result.HasMore,
		"resources": result.Resources,
	})
}

// parseAnichOptionalInt 解析可选整数过滤参数：缺省/空串返回 -1（按上游约定忽略该过滤）
func parseAnichOptionalInt(raw string) (int, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return -1, true
	}
	parsed, err := strconv.Atoi(trimmed)
	if err != nil {
		return 0, false
	}
	return parsed, true
}
