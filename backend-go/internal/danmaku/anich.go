package danmaku

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"zviewer/backend/internal/anich"
	"zviewer/backend/internal/ttlcache"
)

// AniCh 弹幕源。
//
// 复用 internal/anich 的客户端：同样的 /check/api 配置发现、apis[] 容灾与 429 冷却。
// 搜索、分集、弹幕响应都是 protobuf，解析在 anich 包里完成，这里只做字段映射与缓存

const (
	anichSearchCacheTTLMs   = 4 * 60 * 1000
	anichSearchCacheSize    = 100
	anichEpisodesCacheTTLMs = 20 * 60 * 1000
	anichEpisodesCacheSize  = 100
	anichDanmakuCacheTTLMs  = 10 * 60 * 1000
	// 单集弹幕可达数十 KB 到数 MB，缓存条数压小一些
	anichDanmakuCacheSize = 16
	anichMaxSearchResults = 20
	anichDefaultSize      = 25
	anichDefaultColor     = 0xffffff
)

// anichProvider 是 AniCh 弹幕源
type anichProvider struct {
	client        *anich.Client
	searchCache   *ttlcache.Cache[[]SearchResult]
	episodesCache *ttlcache.Cache[[]Episode]
	danmakuCache  *ttlcache.Cache[[]Item]
}

func newAnichProvider(client *anich.Client) *anichProvider {
	if client == nil {
		client = anich.NewClient()
	}
	return &anichProvider{
		client:        client,
		searchCache:   ttlcache.New[[]SearchResult](anichSearchCacheTTLMs, anichSearchCacheSize),
		episodesCache: ttlcache.New[[]Episode](anichEpisodesCacheTTLMs, anichEpisodesCacheSize),
		danmakuCache:  ttlcache.New[[]Item](anichDanmakuCacheTTLMs, anichDanmakuCacheSize),
	}
}

func (p *anichProvider) Name() string { return anich.SourceName }

// SingleKeywordOnly 实现 SingleKeywordSearcher：AniCh 限流严格且 429 会触发全局
// 冷却，不做原文/繁体/简体三路并行搜索，只搜原始关键词
func (p *anichProvider) SingleKeywordOnly() bool { return true }

func (p *anichProvider) Search(ctx context.Context, keyword string, _ Context) ([]SearchResult, error) {
	keyword = strings.TrimSpace(keyword)
	if keyword == "" {
		return []SearchResult{}, nil
	}
	return p.searchCache.Run(keyword, func() ([]SearchResult, error) {
		items, err := p.client.SearchBangumi(ctx, keyword)
		if err != nil {
			return nil, err
		}
		results := make([]SearchResult, 0, len(items))
		for _, item := range items {
			title := strings.TrimSpace(item.Title)
			if item.ID == 0 || title == "" {
				continue
			}
			result := SearchResult{
				ID:     strconv.FormatUint(uint64(item.ID), 10),
				Title:  title,
				Source: anich.SourceID,
				Extra:  map[string]any{"bangumiId": item.ID},
			}
			if image := strings.TrimSpace(item.Image); image != "" {
				cover := image
				result.Cover = &cover
			}
			if tagline := strings.TrimSpace(item.Tagline); tagline != "" {
				description := tagline
				result.Description = &description
			}
			results = append(results, result)
			if len(results) >= anichMaxSearchResults {
				break
			}
		}
		return results, nil
	})
}

func (p *anichProvider) Episodes(ctx context.Context, identifier string, _ Context) ([]Episode, error) {
	parsed, ok := parseIntPrefix(onlyDigits(identifier), 10)
	if !ok || parsed <= 0 || uint64(parsed) > math.MaxUint32 {
		return nil, errors.New("无法解析 AniCh 番剧 ID")
	}
	bangumiID := uint32(parsed)
	key := strconv.FormatUint(uint64(bangumiID), 10)
	return p.episodesCache.Run(key, func() ([]Episode, error) {
		// 详情（标题 + 番剧级 bgm.tv 条目 id）与分集并发拉取：详情失败不阻断分集
		detailCh := make(chan *anich.Detail, 1)
		go func() {
			detail, err := p.client.FetchDetail(ctx, bangumiID)
			if err != nil {
				detailCh <- nil
				return
			}
			detailCh <- detail
		}()
		items, err := p.client.FetchEpisodes(ctx, bangumiID)
		detail := <-detailCh
		if err != nil {
			return nil, err
		}
		bangumiTitle := ""
		bgmSubjectID := ""
		if detail != nil {
			bangumiTitle = strings.TrimSpace(detail.Title)
			bgmSubjectID = detail.SiteID("bangumi")
		}
		episodes := make([]Episode, 0, len(items))
		for index, item := range items {
			sortNumber := item.Sort
			if sortNumber == 0 {
				sortNumber = uint32(index + 1)
			}
			title := strings.TrimSpace(item.Title)
			if title == "" {
				title = fmt.Sprintf("第 %d 集", sortNumber)
			}
			sites := item.Sites
			if sites == nil {
				sites = []anich.Site{}
			}
			params := episodePlaybackParams(bangumiID, sortNumber, item.Duration, sites, bangumiTitle, bgmSubjectID)
			episodes = append(episodes, Episode{
				ID:             fmt.Sprintf("%d-%d", bangumiID, sortNumber),
				Title:          title,
				EpisodeNumber:  float64(sortNumber),
				PlaybackParams: params,
			})
		}
		if len(episodes) == 0 {
			// 剧场版/无分集条目仍给一集占位，与片源侧一致，前端才能发起拉取
			episodes = append(episodes, Episode{
				ID:            fmt.Sprintf("%d-1", bangumiID),
				Title:         "第 1 集",
				EpisodeNumber: 1,
				PlaybackParams: episodePlaybackParams(
					bangumiID, 1, 0, []anich.Site{}, bangumiTitle, bgmSubjectID,
				),
			})
		}
		return episodes, nil
	})
}

// episodePlaybackParams 组装 /fetch 回传的回放参数：sites 供第三方聚合，
// duration 供腾讯弹幕分段，bangumiTitle/bgmSubjectId 供弹弹play 与兜底
func episodePlaybackParams(bangumiID, sortNumber, duration uint32, sites []anich.Site, bangumiTitle, bgmSubjectID string) map[string]any {
	params := map[string]any{
		"bangumiId": bangumiID,
		"episode":   sortNumber,
		"duration":  duration,
		"sites":     sites,
	}
	if bangumiTitle != "" {
		params["bangumiTitle"] = bangumiTitle
	}
	if bgmSubjectID != "" {
		params["bgmSubjectId"] = bgmSubjectID
	}
	return params
}

func (p *anichProvider) Danmaku(ctx context.Context, episode Episode, _ Context) ([]Item, error) {
	bangumiID, ok := anich.ParamUint32(episode.PlaybackParams, "bangumiId")
	if !ok {
		return nil, errors.New("缺少 AniCh 番剧 ID")
	}
	sortNumber, ok := anich.ParamUint32(episode.PlaybackParams, "episode")
	if !ok {
		return nil, errors.New("缺少 AniCh 集数")
	}
	key := fmt.Sprintf("%d-%d", bangumiID, sortNumber)
	return p.danmakuCache.Run(key, func() ([]Item, error) {
		entries, err := p.client.FetchDanmaku(ctx, bangumiID, sortNumber)
		if err != nil {
			return nil, err
		}
		items := make([]Item, 0, len(entries))
		for _, entry := range entries {
			content := entry.Text
			if strings.TrimSpace(content) == "" {
				continue
			}
			id := strings.TrimSpace(entry.ID)
			if id == "" {
				id = fmt.Sprintf("%d-%s", time.Now().UnixMilli(), randomSuffix())
			}
			items = append(items, Item{
				ID:      id,
				Content: content,
				Time:    entry.Time,
				Mode:    mapAnichMode(entry.Type),
				Color:   parseAnichColor(entry.Color),
				Size:    anichDefaultSize,
			})
		}
		if len(items) == 0 {
			// 服务端没有弹幕时按分集 sites 兜底聚合第三方弹幕（B站/腾讯/弹弹play）
			return p.aggregateThirdParty(ctx, episode)
		}
		return items, nil
	})
}

// mapAnichMode 把 AniCh 的 type 映射到统一弹幕模式：1=滚动、2=顶部，其余按滚动处理
func mapAnichMode(rawType uint32) int {
	if rawType == 2 {
		return modeTop
	}
	return modeScroll
}

// parseAnichColor 解析 "#rrggbb" 颜色：缺省、3 位缩写与不带 # 的写法都兼容，
// 非法值回白色
func parseAnichColor(raw string) int {
	trimmed := strings.TrimPrefix(strings.TrimSpace(raw), "#")
	if trimmed == "" {
		return anichDefaultColor
	}
	if len(trimmed) == 3 {
		trimmed = string([]byte{trimmed[0], trimmed[0], trimmed[1], trimmed[1], trimmed[2], trimmed[2]})
	}
	if len(trimmed) != 6 {
		return anichDefaultColor
	}
	parsed, err := strconv.ParseUint(trimmed, 16, 32)
	if err != nil {
		return anichDefaultColor
	}
	return int(parsed)
}
