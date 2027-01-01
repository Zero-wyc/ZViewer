package anich

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// BT 资源搜索：配置里的 torrentSearchApi 是 dandanplay-resource-service 兼容节点，
// 接口为 GET /list?keyword=&subgroup=&type=&r=，返回 {HasMore, Resources[]}

const torrentReqTimeout = 12 * time.Second

// TorrentResource 是一条 BT 资源
type TorrentResource struct {
	Title        string `json:"title"`
	TypeID       int    `json:"typeId"`
	TypeName     string `json:"typeName"`
	SubgroupID   int    `json:"subgroupId"`
	SubgroupName string `json:"subgroupName"`
	Magnet       string `json:"magnet"`
	PageURL      string `json:"pageUrl"`
	FileSize     string `json:"fileSize"`
	PublishDate  string `json:"publishDate"`
}

// TorrentResult 是 BT 资源搜索结果
type TorrentResult struct {
	HasMore   bool              `json:"hasMore"`
	Resources []TorrentResource `json:"resources"`
}

// SearchTorrents 调配置里的 torrentSearchApi 搜索资源；subgroup/type 负值按接口约定忽略
func (c *Client) SearchTorrents(ctx context.Context, keyword string, subgroup, typ int) (*TorrentResult, error) {
	keyword = strings.TrimSpace(keyword)
	if keyword == "" {
		return nil, errors.New("缺少搜索关键词")
	}
	cfg, err := c.CurrentConfig(ctx)
	if err != nil {
		return nil, err
	}
	base := normalizeBaseURL(cfg.TorrentSearchAPI)
	if base == "" {
		return nil, errors.New("AniCh 未配置 BT 搜索地址")
	}
	values := url.Values{}
	values.Set("keyword", keyword)
	if subgroup >= 0 {
		values.Set("subgroup", strconv.Itoa(subgroup))
	}
	if typ >= 0 {
		values.Set("type", strconv.Itoa(typ))
	}
	// r 是防缓存随机数；上游规范未要求固定格式，用纳秒时间即可
	values.Set("r", strconv.FormatInt(time.Now().UnixNano(), 36))

	body, err := c.getExternalBody(ctx, base+"/list?"+values.Encode(), torrentReqTimeout)
	if err != nil {
		return nil, fmt.Errorf("AniCh BT 搜索失败: %w", err)
	}
	if err := checkJSONError(body); err != nil {
		return nil, err
	}
	var result TorrentResult
	if err := json.Unmarshal(body, &result); err != nil {
		return nil, fmt.Errorf("AniCh BT 搜索响应解析失败: %w", err)
	}
	if result.Resources == nil {
		result.Resources = []TorrentResource{}
	}
	return &result, nil
}
