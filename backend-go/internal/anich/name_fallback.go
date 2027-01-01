package anich

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// 按名称回退链：/vod/search → /vod/episode → /vod/get。
// 主链 /vod/{bangumiId}/{episode} 失败或没有线路时用它兜底；上游部分关键词/标签
// 会稳定返回 500，所以每一步都按「能继续就继续、不能就报错」处理

// FetchVodTitles 调 /vod/search，返回各片源站匹配到的作品名/别名
func (c *Client) FetchVodTitles(ctx context.Context, keyword string) ([]string, error) {
	keyword = strings.TrimSpace(keyword)
	if keyword == "" {
		return nil, fmt.Errorf("缺少作品标题")
	}
	raw, err := c.getBody(ctx, "/vod/search?keyword="+url.QueryEscape(keyword))
	if err != nil {
		return nil, err
	}
	return decodeVodStringList(raw, "AniCh 片名搜索响应解析失败")
}

// FetchVodEpisodeLabels 调 /vod/episode?title= 取该作品在各片源站可用的剧集标签
func (c *Client) FetchVodEpisodeLabels(ctx context.Context, title string) ([]string, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return nil, fmt.Errorf("缺少作品标题")
	}
	raw, err := c.getBody(ctx, "/vod/episode?title="+url.QueryEscape(title))
	if err != nil {
		return nil, err
	}
	return decodeVodStringList(raw, "AniCh 剧集标签响应解析失败")
}

// FetchVodByTitle 调 /vod/get?title=&episode= 取线路列表（与 /vod/{id}/{ep} 同结构）
func (c *Client) FetchVodByTitle(ctx context.Context, title, label string) ([]VodItem, error) {
	title = strings.TrimSpace(title)
	label = strings.TrimSpace(label)
	if title == "" || label == "" {
		return nil, fmt.Errorf("缺少片名或剧集标签")
	}
	raw, err := c.getProto(ctx, "/vod/get?title="+url.QueryEscape(title)+"&episode="+url.QueryEscape(label))
	if err != nil {
		return nil, err
	}
	items, err := DecodeVodResponse(raw)
	if err != nil {
		return nil, fmt.Errorf("AniCh 片源响应解析失败: %w", err)
	}
	return items, nil
}

// decodeVodStringList 解析 JSON 字符串数组，兼容 {"error":true,"message":...} 错误体
func decodeVodStringList(raw []byte, parseErrPrefix string) ([]string, error) {
	if err := checkJSONError(raw); err != nil {
		return nil, err
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, fmt.Errorf("%s: %w", parseErrPrefix, err)
	}
	return list, nil
}

// pickVodTitle 候选标题里优先与原标题完全一致的，否则取第一条非空
func pickVodTitle(candidates []string, keyword string) string {
	trimmed := strings.TrimSpace(keyword)
	first := ""
	for _, candidate := range candidates {
		value := strings.TrimSpace(candidate)
		if value == "" {
			continue
		}
		if value == trimmed {
			return value
		}
		if first == "" {
			first = value
		}
	}
	return first
}

var vodEpisodeLabelPattern = regexp.MustCompile(`^第0*(\d+)[集话]$`)

// pickVodEpisodeLabel 从剧集标签里找当前集：先精确匹配集标题，再匹配「第N集/第N话」
func pickVodEpisodeLabel(labels []string, episodeNumber uint32, episodeTitle string) string {
	cleaned := make([]string, 0, len(labels))
	for _, label := range labels {
		if value := strings.TrimSpace(label); value != "" {
			cleaned = append(cleaned, value)
		}
	}
	trimmedTitle := strings.TrimSpace(episodeTitle)
	if trimmedTitle != "" {
		for _, label := range cleaned {
			if label == trimmedTitle {
				return label
			}
		}
	}
	target := fmt.Sprintf("%d", episodeNumber)
	for _, label := range cleaned {
		match := vodEpisodeLabelPattern.FindStringSubmatch(label)
		if len(match) == 2 && match[1] == target {
			return label
		}
	}
	return ""
}
