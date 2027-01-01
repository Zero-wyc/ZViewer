package anich

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 第三方弹幕拉取：AniCh 分集的 sites 里带 bili_cid / bili_hmt_cid / qq，详情 sites
// 带番剧级 bgm.tv 条目 id（弹弹play）。仅在 AniCh 服务端弹幕为空时作为兜底

const (
	externalReqTimeout  = 12 * time.Second
	externalWorkers     = 3
	maxBiliSegments     = 100
	qqWindowMs          = 120000
	maxQQWindows        = 60
	maxQQUnknownWindows = 12
)

// BiliDanmaku 是 B站弹幕分片解出的单条（时间为毫秒，模式为 B站原始取值）
type BiliDanmaku struct {
	ID         string
	ProgressMs int64
	Mode       uint32
	FontSize   uint32
	Color      uint32
	Content    string
}

// QQDanmaku 是腾讯视频弹幕分片解出的单条（时间为毫秒）
type QQDanmaku struct {
	ID       string
	OffsetMs int64
	Content  string
	RickType int
}

// DandanComment 是弹弹play 评论解出的单条（P 为原始 "时间,模式,颜色,用户" 参数串）
type DandanComment struct {
	ID      string
	P       string
	Content string
}

// FetchBiliDanmaku 逐分片拉取 B站弹幕：GET {bilibiliApiUrl}/?type=1&oid={cid}&segment_index=n
//
// 响应为 gzip 的 protobuf；超出分片范围时上游返回 304/404 或空体，视为结束
func (c *Client) FetchBiliDanmaku(ctx context.Context, cid string) ([]BiliDanmaku, error) {
	cid = strings.TrimSpace(cid)
	if cid == "" {
		return nil, errors.New("缺少 B站 cid")
	}
	cfg, err := c.CurrentConfig(ctx)
	if err != nil {
		return nil, err
	}
	base := normalizeBaseURL(cfg.BilibiliAPIURL)
	if base == "" {
		return nil, errors.New("AniCh 未配置 bilibiliApiUrl")
	}
	items := make([]BiliDanmaku, 0, 512)
	for segment := 1; segment <= maxBiliSegments; segment++ {
		rawURL := base + "/?type=1&oid=" + url.QueryEscape(cid) + "&segment_index=" + strconv.Itoa(segment)
		status, body, err := c.getExternal(ctx, rawURL, externalReqTimeout)
		if err != nil {
			if segment == 1 {
				return nil, fmt.Errorf("AniCh B站弹幕请求失败: %w", err)
			}
			log.Printf("[anich] B站弹幕分片中断 cid=%s segment=%d: %v", cid, segment, err)
			break
		}
		if status != http.StatusOK || len(bytes.TrimSpace(body)) == 0 {
			// 首段 5xx 视为失败（304/404 表示没有更多分片）
			if segment == 1 && status >= http.StatusInternalServerError {
				return nil, fmt.Errorf("AniCh B站弹幕请求失败: HTTP %d", status)
			}
			break
		}
		page, err := decodeBiliDanmaku(body)
		if err != nil {
			if segment == 1 {
				return nil, fmt.Errorf("AniCh B站弹幕解析失败: %w", err)
			}
			log.Printf("[anich] B站弹幕解析中断 cid=%s segment=%d: %v", cid, segment, err)
			break
		}
		if len(page) == 0 {
			break
		}
		items = append(items, page...)
	}
	return items, nil
}

// decodeBiliDanmaku 解 B站弹幕分片：外层 1 repeated Elem（4/5 为元信息，忽略）
func decodeBiliDanmaku(raw []byte) ([]BiliDanmaku, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return nil, err
	}
	items := make([]BiliDanmaku, 0, 64)
	for _, field := range fields {
		if field.num != 1 || !field.isBytes() {
			continue
		}
		item, err := decodeBiliDanmakuItem(field.bytes)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func decodeBiliDanmakuItem(raw []byte) (BiliDanmaku, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return BiliDanmaku{}, err
	}
	var item BiliDanmaku
	var idText string
	var numericColor uint64
	for _, field := range fields {
		switch field.num {
		case 1:
			if field.isVarint() {
				item.ID = strconv.FormatUint(field.u64, 10)
			}
		case 2:
			if field.isVarint() {
				item.ProgressMs = int64(field.u64)
			}
		case 3:
			if field.isVarint() {
				item.Mode = field.uint32()
			}
		case 4:
			if field.isVarint() {
				item.FontSize = field.uint32()
			}
		case 5:
			if field.isVarint() {
				numericColor = field.u64
			}
		case 7:
			if field.isBytes() {
				item.Content = field.text()
			}
		case 12:
			if field.isBytes() {
				idText = strings.TrimSpace(field.text())
			}
		}
	}
	if idText != "" {
		item.ID = idText
	}
	item.Color = uint32(numericColor)
	return item, nil
}

// FetchQQDanmaku 分段拉取腾讯视频弹幕：
// GET {qqVideoApiUrl}/barrage/segment/{vid}/t/v1/{startMs}/{endMs}
//
// 每段窗口 120s（上游更大的窗口会 404）；durationSec=0 时逐段探测直到空段
func (c *Client) FetchQQDanmaku(ctx context.Context, qqID string, durationSec uint32) ([]QQDanmaku, error) {
	vid := strings.TrimSpace(qqID)
	if index := strings.LastIndex(vid, "/"); index >= 0 {
		vid = strings.TrimSpace(vid[index+1:])
	}
	if vid == "" {
		return nil, errors.New("缺少腾讯视频 vid")
	}
	cfg, err := c.CurrentConfig(ctx)
	if err != nil {
		return nil, err
	}
	base := normalizeBaseURL(cfg.QQVideoAPIURL)
	if base == "" {
		return nil, errors.New("AniCh 未配置 qqVideoApiUrl")
	}

	if durationSec == 0 {
		items := make([]QQDanmaku, 0, 256)
		for index := 0; index < maxQQUnknownWindows; index++ {
			page, err := c.fetchQQWindow(ctx, base, vid, index)
			if err != nil {
				if index == 0 {
					return nil, err
				}
				log.Printf("[anich] 腾讯弹幕分片中断 vid=%s index=%d: %v", vid, index, err)
				break
			}
			if len(page) == 0 {
				break
			}
			items = append(items, page...)
		}
		return items, nil
	}

	windows := int((uint64(durationSec)*1000 + qqWindowMs - 1) / qqWindowMs)
	if windows < 1 {
		windows = 1
	}
	if windows > maxQQWindows {
		windows = maxQQWindows
	}
	pages := make([][]QQDanmaku, windows)
	errs := make([]error, windows)
	sem := make(chan struct{}, externalWorkers)
	var wait sync.WaitGroup
	for index := 0; index < windows; index++ {
		wait.Add(1)
		go func(i int) {
			defer wait.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			pages[i], errs[i] = c.fetchQQWindow(ctx, base, vid, i)
		}(index)
	}
	wait.Wait()

	items := make([]QQDanmaku, 0, 512)
	failed := 0
	for index := 0; index < windows; index++ {
		if errs[index] != nil {
			failed++
			continue
		}
		items = append(items, pages[index]...)
	}
	if failed == windows {
		return nil, errs[0]
	}
	return items, nil
}

func (c *Client) fetchQQWindow(ctx context.Context, base, vid string, index int) ([]QQDanmaku, error) {
	start := index * qqWindowMs
	end := start + qqWindowMs
	rawURL := base + "/barrage/segment/" + url.PathEscape(vid) + "/t/v1/" +
		strconv.Itoa(start) + "/" + strconv.Itoa(end)
	status, body, err := c.getExternal(ctx, rawURL, externalReqTimeout)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK || len(bytes.TrimSpace(body)) == 0 {
		return nil, nil
	}
	var payload struct {
		BarrageList []struct {
			ID         json.RawMessage `json:"id"`
			TimeOffset json.RawMessage `json:"time_offset"`
			Content    string          `json:"content"`
			RickType   int             `json:"rick_type"`
		} `json:"barrage_list"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("AniCh 腾讯弹幕响应解析失败: %w", err)
	}
	items := make([]QQDanmaku, 0, len(payload.BarrageList))
	for _, entry := range payload.BarrageList {
		if strings.TrimSpace(entry.Content) == "" {
			continue
		}
		offset, _ := jsonScalarInt64(entry.TimeOffset)
		items = append(items, QQDanmaku{
			ID:       jsonScalarString(entry.ID),
			OffsetMs: offset,
			Content:  entry.Content,
			RickType: entry.RickType,
		})
	}
	return items, nil
}

// FetchDandanComments 按 bgm.tv 条目 id + 集号从弹弹play 取评论：
// /api/v2/bangumi/bgmtv/{id} 找 episodeId → /api/v2/comment/{episodeId}
func (c *Client) FetchDandanComments(ctx context.Context, bgmSubjectID string, episodeNumber uint32, episodeTitle string) ([]DandanComment, error) {
	bgmSubjectID = strings.TrimSpace(bgmSubjectID)
	if bgmSubjectID == "" {
		return nil, errors.New("缺少 bangumi 条目 ID")
	}
	cfg, err := c.CurrentConfig(ctx)
	if err != nil {
		return nil, err
	}
	base := normalizeBaseURL(cfg.DandanAPIURL)
	if base == "" {
		return nil, errors.New("AniCh 未配置 dandanApiUrl")
	}

	bangumiRaw, err := c.getExternalBody(ctx, base+"/api/v2/bangumi/bgmtv/"+url.PathEscape(bgmSubjectID), externalReqTimeout)
	if err != nil {
		return nil, fmt.Errorf("AniCh 弹弹play 番剧请求失败: %w", err)
	}
	var bangumiPayload struct {
		Success      bool   `json:"success"`
		ErrorMessage string `json:"errorMessage"`
		Bangumi      *struct {
			Episodes []struct {
				EpisodeID     json.RawMessage `json:"episodeId"`
				EpisodeNumber string          `json:"episodeNumber"`
				EpisodeTitle  string          `json:"episodeTitle"`
			} `json:"episodes"`
		} `json:"bangumi"`
	}
	if err := json.Unmarshal(bangumiRaw, &bangumiPayload); err != nil {
		return nil, fmt.Errorf("AniCh 弹弹play 番剧响应解析失败: %w", err)
	}
	if bangumiPayload.Bangumi == nil || !bangumiPayload.Success {
		message := strings.TrimSpace(bangumiPayload.ErrorMessage)
		if message == "" {
			message = "未找到指定的弹弹play 番剧"
		}
		return nil, errors.New(message)
	}

	episodeID := ""
	for _, ep := range bangumiPayload.Bangumi.Episodes {
		if parseEpisodeNumber(ep.EpisodeNumber) == episodeNumber {
			episodeID = jsonScalarString(ep.EpisodeID)
			break
		}
	}
	if episodeID == "" && strings.TrimSpace(episodeTitle) != "" {
		trimmedTitle := strings.TrimSpace(episodeTitle)
		for _, ep := range bangumiPayload.Bangumi.Episodes {
			if strings.TrimSpace(ep.EpisodeTitle) == trimmedTitle {
				episodeID = jsonScalarString(ep.EpisodeID)
				break
			}
		}
	}
	if episodeID == "" {
		return nil, fmt.Errorf("未找到第 %d 集对应的弹弹play 资源", episodeNumber)
	}

	commentRaw, err := c.getExternalBody(
		ctx,
		base+"/api/v2/comment/"+url.PathEscape(episodeID)+"?withRelated=false&chConvert=0",
		externalReqTimeout,
	)
	if err != nil {
		return nil, fmt.Errorf("AniCh 弹弹play 弹幕请求失败: %w", err)
	}
	var commentPayload struct {
		Comments []struct {
			CID json.RawMessage `json:"cid"`
			P   string          `json:"p"`
			M   string          `json:"m"`
		} `json:"comments"`
	}
	if err := json.Unmarshal(commentRaw, &commentPayload); err != nil {
		return nil, fmt.Errorf("AniCh 弹弹play 弹幕响应解析失败: %w", err)
	}
	items := make([]DandanComment, 0, len(commentPayload.Comments))
	for _, comment := range commentPayload.Comments {
		if strings.TrimSpace(comment.M) == "" {
			continue
		}
		items = append(items, DandanComment{
			ID:      jsonScalarString(comment.CID),
			P:       comment.P,
			Content: comment.M,
		})
	}
	return items, nil
}

func parseEpisodeNumber(raw string) uint32 {
	parsed, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 32)
	if err != nil {
		return 0
	}
	return uint32(parsed)
}

// jsonScalarString 把 JSON 字符串或数字统一取成字符串
func jsonScalarString(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var value string
		if json.Unmarshal(trimmed, &value) == nil {
			return value
		}
		return ""
	}
	return string(trimmed)
}

// jsonScalarInt64 把 JSON 数字或数字字符串解析成整数
func jsonScalarInt64(raw json.RawMessage) (int64, bool) {
	text := strings.TrimSpace(jsonScalarString(raw))
	if text == "" {
		return 0, false
	}
	if value, err := strconv.ParseInt(text, 10, 64); err == nil {
		return value, true
	}
	if value, err := strconv.ParseFloat(text, 64); err == nil {
		return int64(value), true
	}
	return 0, false
}
