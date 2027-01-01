package anich

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"

	"zviewer/backend/internal/anisubs"
	"zviewer/backend/internal/ttlcache"
)

const (
	searchCacheTTLMs   = 4 * 60 * 1000
	searchCacheSize    = 200
	episodesCacheTTLMs = 20 * 60 * 1000
	episodesCacheSize  = 200
	maxSearchResults   = 30
)

type provider struct {
	client        *Client
	searchCache   *ttlcache.Cache[[]SearchResult]
	episodesCache *ttlcache.Cache[[]Episode]
}

var _ Provider = (*provider)(nil)

// NewProvider 构造单源 Provider，搜索与分集在 provider 层做 TTL 缓存
func NewProvider(client *Client) Provider {
	if client == nil {
		client = NewClient()
	}
	return &provider{
		client:        client,
		searchCache:   ttlcache.New[[]SearchResult](searchCacheTTLMs, searchCacheSize),
		episodesCache: ttlcache.New[[]Episode](episodesCacheTTLMs, episodesCacheSize),
	}
}

func (p *provider) Name() string { return SourceName }

func (p *provider) Search(ctx context.Context, keyword string) ([]SearchResult, error) {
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
				Source: SourceID,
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
			if len(results) >= maxSearchResults {
				break
			}
		}
		return results, nil
	})
}

func (p *provider) Episodes(ctx context.Context, identifier string) ([]Episode, error) {
	id64, err := strconv.ParseUint(strings.TrimSpace(identifier), 10, 32)
	if err != nil || id64 == 0 {
		return nil, fmt.Errorf("%w: %s", ErrInvalidIdentifier, identifier)
	}
	bangumiID := uint32(id64)
	key := strconv.FormatUint(id64, 10)
	return p.episodesCache.Run(key, func() ([]Episode, error) {
		// 详情（标题、番剧级站点映射）与分集并发拉取：详情失败不阻断分集
		detailCh := make(chan *Detail, 1)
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
				sites = []Site{}
			}
			params := map[string]any{
				"bangumiId": bangumiID,
				"episode":   sortNumber,
				"title":     title,
				"duration":  item.Duration,
				"sites":     sites,
				"opStart":   item.OpStart,
				"opEnd":     item.OpEnd,
				"edStart":   item.EdStart,
				"edEnd":     item.EdEnd,
			}
			// bangumiTitle 供按名称回退；bgmSubjectId 是番剧级 bgm.tv 条目 id，供弹幕聚合
			if bangumiTitle != "" {
				params["bangumiTitle"] = bangumiTitle
			}
			if bgmSubjectID != "" {
				params["bgmSubjectId"] = bgmSubjectID
			}
			episodes = append(episodes, Episode{
				ID:             fmt.Sprintf("%d-%d", bangumiID, sortNumber),
				Title:          title,
				EpisodeNumber:  float64(sortNumber),
				PlaybackParams: params,
			})
		}
		if len(episodes) == 0 {
			// 剧场版/无分集条目仍给一集占位，前端才能发起 /vod/{id}/1
			title := "第 1 集"
			params := map[string]any{
				"bangumiId": bangumiID,
				"episode":   uint32(1),
				"title":     title,
				"duration":  uint32(0),
				"sites":     []Site{},
				"opStart":   uint32(0),
				"opEnd":     uint32(0),
				"edStart":   uint32(0),
				"edEnd":     uint32(0),
			}
			if bangumiTitle != "" {
				params["bangumiTitle"] = bangumiTitle
			}
			if bgmSubjectID != "" {
				params["bgmSubjectId"] = bgmSubjectID
			}
			episodes = append(episodes, Episode{
				ID:             fmt.Sprintf("%d-1", bangumiID),
				Title:          title,
				EpisodeNumber:  1,
				PlaybackParams: params,
			})
		}
		sort.SliceStable(episodes, func(i, j int) bool {
			return episodes[i].EpisodeNumber < episodes[j].EpisodeNumber
		})
		return episodes, nil
	})
}

func (p *provider) PlaybackURL(ctx context.Context, episode Episode) (*PlaybackURL, error) {
	bangumiID, ok := ParamUint32(episode.PlaybackParams, "bangumiId")
	if !ok {
		return nil, ErrMissingPlaybackParams
	}
	sortNumber, ok := ParamUint32(episode.PlaybackParams, "episode")
	if !ok {
		return nil, ErrMissingPlaybackParams
	}
	items, err := p.client.FetchVod(ctx, bangumiID, sortNumber)
	if err != nil || len(items) == 0 {
		// 主链失败或没有线路时按名称回退；回退也失败则保留主链错误
		if fallback, fallbackErr := p.fallbackVodByName(ctx, episode, sortNumber); fallbackErr == nil && len(fallback) > 0 {
			items, err = fallback, nil
		}
	}
	if err != nil {
		return nil, err
	}
	lines := RankVodLines(BuildVodLines(items))
	if len(lines) == 0 {
		return nil, ErrNoPlayableURL
	}
	selected := p.pickReachable(ctx, lines)
	format := ""
	if detected := anisubs.DetectMediaFormat(selected.URL); detected != anisubs.FormatUnknown {
		format = string(detected)
	}
	return &PlaybackURL{URL: selected.URL, Format: format}, nil
}

// fallbackVodByName 按名称回退链：/vod/search → /vod/episode → /vod/get
//
// 依赖分集里的 bangumiTitle；/vod/search 只是候选标题，失败时沿用原关键词继续，
// 真正决定能否回退的是剧集标签与 /vod/get（后者部分标签会 500）
func (p *provider) fallbackVodByName(ctx context.Context, episode Episode, sortNumber uint32) ([]VodItem, error) {
	title := ParamString(episode.PlaybackParams, "bangumiTitle")
	if title == "" {
		return nil, errors.New("缺少番剧标题，无法按名称回退")
	}
	if candidates, err := p.client.FetchVodTitles(ctx, title); err == nil {
		if picked := pickVodTitle(candidates, title); picked != "" {
			title = picked
		}
	}
	labels, err := p.client.FetchVodEpisodeLabels(ctx, title)
	if err != nil {
		return nil, err
	}
	label := pickVodEpisodeLabel(labels, sortNumber, episode.Title)
	if label == "" {
		return nil, errors.New("未找到匹配的剧集标签")
	}
	return p.client.FetchVodByTitle(ctx, title, label)
}

// pickReachable 探测排序靠前的若干条线路，返回其中优先级最高且可达的一条；
// 全部探测失败时仍回退排序第一条，避免误杀拒绝探测请求的 CDN
func (p *provider) pickReachable(ctx context.Context, lines []VodLine) VodLine {
	count := p.client.probeCount
	if count <= 0 || count > len(lines) {
		count = len(lines)
	}
	if count <= 1 {
		return lines[0]
	}
	reachable := make([]bool, count)
	var wait sync.WaitGroup
	for index := 0; index < count; index++ {
		wait.Add(1)
		go func(i int) {
			defer wait.Done()
			reachable[i] = p.client.probeMedia(ctx, lines[i].URL)
		}(index)
	}
	wait.Wait()
	for index := 0; index < count; index++ {
		if reachable[index] {
			return lines[index]
		}
	}
	return lines[0]
}
