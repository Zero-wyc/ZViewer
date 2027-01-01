package anich

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
)

// 外部站点 ID 解析：GET /applink/resolve?site=&id=
//
// 常见返回：
//   - type=bangumi：{id, source, matchedId} 直接命中番剧
//   - type=search：{keyword, source, seriesId, matchedId} 只给出搜索建议
//   - type=none：未命中

// ApplinkResult 是 /applink/resolve 的响应
type ApplinkResult struct {
	Type      string `json:"type"`
	ID        uint32 `json:"id,omitempty"`
	Keyword   string `json:"keyword,omitempty"`
	Source    string `json:"source,omitempty"`
	SeriesID  uint32 `json:"seriesId,omitempty"`
	MatchedID string `json:"matchedId,omitempty"`
}

// ResolveApplink 把外部站点 ID 解析为 AniCh 番剧或搜索建议
func (c *Client) ResolveApplink(ctx context.Context, site, id string) (*ApplinkResult, error) {
	site = strings.TrimSpace(site)
	id = strings.TrimSpace(id)
	if site == "" {
		return nil, errors.New("缺少 site")
	}
	if id == "" {
		return nil, errors.New("缺少 id")
	}
	values := url.Values{}
	values.Set("site", site)
	values.Set("id", id)
	raw, err := c.getBody(ctx, "/applink/resolve?"+values.Encode())
	if err != nil {
		return nil, err
	}
	if err := checkJSONError(raw); err != nil {
		return nil, err
	}
	var result ApplinkResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return nil, fmt.Errorf("AniCh applink 响应解析失败: %w", err)
	}
	if strings.TrimSpace(result.Type) == "" {
		result.Type = "none"
	}
	return &result, nil
}
