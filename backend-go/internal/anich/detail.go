package anich

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// /bangumi/detail/{id}：JSON 响应，提供番剧标题与番剧级外部站点映射（bgm.tv 条目 id 等）。
// 标题用于第三方弹幕聚合/按名称回退，站点映射用于定位弹弹play 番剧

const detailReqTimeout = 5 * time.Second

// Detail 是 /bangumi/detail/{id} 响应里本包用到的字段
type Detail struct {
	ID    uint32 `json:"id"`
	Title string `json:"title"`
	Sites []Site `json:"sites"`
}

// FetchDetail 取番剧详情；单独限 5s，避免详情慢把分集列表拖住
func (c *Client) FetchDetail(ctx context.Context, bangumiID uint32) (*Detail, error) {
	reqCtx, cancel := context.WithTimeout(ctx, detailReqTimeout)
	defer cancel()
	raw, err := c.getBody(reqCtx, "/bangumi/detail/"+strconv.FormatUint(uint64(bangumiID), 10))
	if err != nil {
		return nil, err
	}
	if err := checkJSONError(raw); err != nil {
		return nil, err
	}
	var detail Detail
	if err := json.Unmarshal(raw, &detail); err != nil {
		return nil, fmt.Errorf("AniCh 详情响应解析失败: %w", err)
	}
	return &detail, nil
}

// SiteID 取外部站点映射里的 id（找不到返回空串）
func (d *Detail) SiteID(site string) string {
	if d == nil {
		return ""
	}
	for _, item := range d.Sites {
		if item.Site == site {
			return strings.TrimSpace(item.ID)
		}
	}
	return ""
}

// checkJSONError 从 {"error":true,"message":"..."} 形式的响应体提取业务错误
func checkJSONError(body []byte) error {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil
	}
	var payload struct {
		Error   bool   `json:"error"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(trimmed, &payload); err != nil {
		return nil
	}
	if !payload.Error {
		return nil
	}
	if message := strings.TrimSpace(payload.Message); message != "" {
		return errors.New(message)
	}
	return errors.New("AniCh 上游返回错误")
}
