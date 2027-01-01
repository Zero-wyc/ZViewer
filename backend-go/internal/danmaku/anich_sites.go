package danmaku

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"

	"zviewer/backend/internal/anich"
)

// AniCh 第三方弹幕兜底：服务端 /danmaku 为空时，按分集 sites 并行抓
// B站（bili_cid / bili_hmt_cid）、腾讯视频（qq）与弹弹play（番剧级 bgm 条目 id）。
// 任一源失败忽略，全部失败才返回错误；合并后按「内容 + 1 秒时间桶」去重

func (p *anichProvider) aggregateThirdParty(ctx context.Context, episode Episode) ([]Item, error) {
	params := episode.PlaybackParams
	sites := siteIDsFromParams(params)
	sortNumber, _ := anich.ParamUint32(params, "episode")
	duration, _ := anich.ParamUint32(params, "duration")
	bgmSubjectID := anich.ParamString(params, "bgmSubjectId")

	type source struct {
		fetch func(context.Context) ([]Item, error)
	}
	sources := make([]source, 0, 3)
	if cid := firstNonEmpty(sites["bili_cid"], sites["bili_hmt_cid"]); cid != "" {
		sources = append(sources, source{func(ctx context.Context) ([]Item, error) {
			return p.fetchBiliItems(ctx, cid)
		}})
	}
	if qqID := strings.TrimSpace(sites["qq"]); qqID != "" {
		sources = append(sources, source{func(ctx context.Context) ([]Item, error) {
			return p.fetchQQItems(ctx, qqID, duration)
		}})
	}
	if bgmSubjectID != "" && sortNumber > 0 {
		episodeTitle := strings.TrimSpace(episode.Title)
		sources = append(sources, source{func(ctx context.Context) ([]Item, error) {
			return p.fetchThirdPartyDandanItems(ctx, bgmSubjectID, sortNumber, episodeTitle)
		}})
	}
	if len(sources) == 0 {
		return []Item{}, nil
	}

	results := make([][]Item, len(sources))
	errs := make([]error, len(sources))
	var wait sync.WaitGroup
	for index, item := range sources {
		wait.Add(1)
		go func(slot int, fetch func(context.Context) ([]Item, error)) {
			defer wait.Done()
			results[slot], errs[slot] = fetch(ctx)
		}(index, item.fetch)
	}
	wait.Wait()

	merged := make([]Item, 0, 256)
	seen := make(map[string]struct{}, 256)
	failures := 0
	var firstErr error
	for index := range sources {
		if errs[index] != nil {
			failures++
			if firstErr == nil {
				firstErr = errs[index]
			}
			continue
		}
		for _, item := range results[index] {
			content := strings.TrimSpace(item.Content)
			if content == "" {
				continue
			}
			key := content + "|" + strconv.FormatInt(int64(math.Round(item.Time)), 10)
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			item.Content = content
			merged = append(merged, item)
		}
	}
	if failures == len(sources) {
		return nil, fmt.Errorf("AniCh 服务端弹幕为空，第三方弹幕拉取失败：%w", firstErr)
	}
	sort.SliceStable(merged, func(i, j int) bool { return merged[i].Time < merged[j].Time })
	return merged, nil
}

func (p *anichProvider) fetchBiliItems(ctx context.Context, cid string) ([]Item, error) {
	entries, err := p.client.FetchBiliDanmaku(ctx, cid)
	if err != nil {
		return nil, err
	}
	items := make([]Item, 0, len(entries))
	for _, entry := range entries {
		if strings.TrimSpace(entry.Content) == "" {
			continue
		}
		id := strings.TrimSpace(entry.ID)
		if id == "" {
			id = fmt.Sprintf("bili-%d-%s", entry.ProgressMs, randomSuffix())
		}
		size := int(entry.FontSize)
		if size <= 0 {
			size = anichDefaultSize
		}
		items = append(items, Item{
			ID:      id,
			Content: entry.Content,
			Time:    float64(entry.ProgressMs) / 1000,
			Mode:    mapBiliMode(entry.Mode),
			Color:   int(entry.Color),
			Size:    size,
		})
	}
	return items, nil
}

// mapBiliMode：B站 4=底部、5=顶部，其余（滚动/逆向/高级/代码）都按滚动
func mapBiliMode(raw uint32) int {
	switch raw {
	case 4:
		return modeBottom
	case 5:
		return modeTop
	default:
		return modeScroll
	}
}

func (p *anichProvider) fetchQQItems(ctx context.Context, qqID string, duration uint32) ([]Item, error) {
	entries, err := p.client.FetchQQDanmaku(ctx, qqID, duration)
	if err != nil {
		return nil, err
	}
	items := make([]Item, 0, len(entries))
	for _, entry := range entries {
		if strings.TrimSpace(entry.Content) == "" {
			continue
		}
		id := strings.TrimSpace(entry.ID)
		if id == "" {
			id = fmt.Sprintf("qq-%d-%s", entry.OffsetMs, randomSuffix())
		}
		mode := modeScroll
		if entry.RickType > 1 {
			mode = modeTop
		}
		items = append(items, Item{
			ID:      id,
			Content: entry.Content,
			Time:    float64(entry.OffsetMs) / 1000,
			Mode:    mode,
			Color:   anichDefaultColor,
			Size:    anichDefaultSize,
		})
	}
	return items, nil
}

func (p *anichProvider) fetchThirdPartyDandanItems(ctx context.Context, bgmSubjectID string, episodeNumber uint32, episodeTitle string) ([]Item, error) {
	entries, err := p.client.FetchDandanComments(ctx, bgmSubjectID, episodeNumber, episodeTitle)
	if err != nil {
		return nil, err
	}
	items := make([]Item, 0, len(entries))
	for _, entry := range entries {
		if strings.TrimSpace(entry.Content) == "" {
			continue
		}
		timeSeconds, mode, size, color := parseAnichDandanP(entry.P)
		id := strings.TrimSpace(entry.ID)
		if id == "" {
			id = fmt.Sprintf("dandan-%d-%s", int64(timeSeconds*1000), randomSuffix())
		}
		items = append(items, Item{
			ID:      id,
			Content: entry.Content,
			Time:    timeSeconds,
			Mode:    mode,
			Color:   color,
			Size:    size,
		})
	}
	return items, nil
}

// parseAnichDandanP 解析弹弹play 评论的 p 字段。
//
// AniCh 代理返回 "时间,模式,颜色,用户hash"（4 段）；也兼容 "时间,模式,字号,颜色,..."
// 写法：第 3 段像字号（≤100）且第 4 段大于 100 时按字号/颜色解析。模式：1=滚动、4=底部、5=顶部
func parseAnichDandanP(p string) (timeSeconds float64, mode, size, color int) {
	timeSeconds = 0
	mode = modeScroll
	size = anichDefaultSize
	color = anichDefaultColor
	parts := strings.Split(strings.TrimSpace(p), ",")
	if len(parts) < 3 {
		return
	}
	if parsed, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64); err == nil {
		timeSeconds = parsed
	}
	rawMode, _ := strconv.Atoi(strings.TrimSpace(parts[1]))
	mode = mapAnichDandanMode(rawMode)
	third, thirdErr := strconv.Atoi(strings.TrimSpace(parts[2]))
	fourth, fourthErr := 0, fmt.Errorf("missing")
	if len(parts) >= 4 {
		fourth, fourthErr = strconv.Atoi(strings.TrimSpace(parts[3]))
	}
	if thirdErr == nil && fourthErr == nil && third > 0 && third <= 100 && fourth > 100 {
		size = third
		color = fourth
		return
	}
	if thirdErr == nil {
		color = third
	}
	return
}

// mapAnichDandanMode：弹弹play 1=滚动、4=底部、5=顶部，其余按滚动
func mapAnichDandanMode(raw int) int {
	switch raw {
	case 4:
		return modeBottom
	case 5:
		return modeTop
	default:
		return modeScroll
	}
}

// siteIDsFromParams 取分集 playbackParams.sites；直传是 []anich.Site，经前端 JSON
// 往返后变成 []any（每项 {"site","id"}），两种形态都要兼容
func siteIDsFromParams(params map[string]any) map[string]string {
	result := make(map[string]string, 8)
	if params == nil {
		return result
	}
	add := func(site, id string) {
		site = strings.TrimSpace(site)
		id = strings.TrimSpace(id)
		if site == "" || id == "" {
			return
		}
		if _, exists := result[site]; !exists {
			result[site] = id
		}
	}
	switch typed := params["sites"].(type) {
	case []anich.Site:
		for _, site := range typed {
			add(site.Site, site.ID)
		}
	case []any:
		for _, entry := range typed {
			item, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			site, _ := item["site"].(string)
			id, _ := item["id"].(string)
			add(site, id)
		}
	}
	return result
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
