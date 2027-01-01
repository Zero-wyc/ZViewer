package anich

import (
	"context"
	"fmt"
	"log"
	"strconv"
)

// AniCh 服务端弹幕：/danmaku?bangumi=&episode=&skip= 返回 protobuf，
// 每页上限约 3000 条，响应里的 skip 字段是下一页游标

const (
	maxDanmakuPages = 10
)

// DanmakuItem 是 /danmaku 解出的单条弹幕
type DanmakuItem struct {
	ID    string
	Color string
	Date  float64
	Text  string
	Time  float64
	Type  uint32
}

// DanmakuPage 是 /danmaku 的一页响应；NextSkip 为 0 表示没有更多
type DanmakuPage struct {
	Items    []DanmakuItem
	NextSkip uint32
}

// FetchDanmaku 逐页拉取一集全部弹幕。
//
// 第一页失败直接返回错误；翻页途中失败保留已拿到的页并记日志，不因后续页
// 失败把整集弹幕丢掉。NextSkip 不前进时停止，避免上游返回异常游标时死循环
func (c *Client) FetchDanmaku(ctx context.Context, bangumiID, episode uint32) ([]DanmakuItem, error) {
	items := make([]DanmakuItem, 0, 512)
	skip := uint32(0)
	for page := 0; page < maxDanmakuPages; page++ {
		path := "/danmaku?bangumi=" + strconv.FormatUint(uint64(bangumiID), 10) +
			"&episode=" + strconv.FormatUint(uint64(episode), 10) +
			"&skip=" + strconv.FormatUint(uint64(skip), 10)
		raw, err := c.getProto(ctx, path)
		if err != nil {
			if page > 0 {
				log.Printf("[anich] 弹幕翻页中断（bangumi=%d episode=%d skip=%d）: %v", bangumiID, episode, skip, err)
				return items, nil
			}
			return nil, err
		}
		current, err := DecodeDanmakuResponse(raw)
		if err != nil {
			return nil, fmt.Errorf("AniCh 弹幕响应解析失败: %w", err)
		}
		items = append(items, current.Items...)
		if len(current.Items) == 0 || current.NextSkip <= skip {
			break
		}
		skip = current.NextSkip
	}
	return items, nil
}

// DecodeDanmakuResponse 解 /danmaku：1 repeated DanmakuItem，2 uint32 skip（下一页游标）
func DecodeDanmakuResponse(raw []byte) (DanmakuPage, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return DanmakuPage{}, err
	}
	page := DanmakuPage{Items: make([]DanmakuItem, 0, 64)}
	for _, field := range fields {
		switch field.num {
		case 1:
			if !field.isBytes() {
				continue
			}
			item, err := decodeDanmakuItem(field.bytes)
			if err != nil {
				return DanmakuPage{}, err
			}
			page.Items = append(page.Items, item)
		case 2:
			if field.isVarint() {
				page.NextSkip = field.uint32()
			}
		}
	}
	return page, nil
}

func decodeDanmakuItem(raw []byte) (DanmakuItem, error) {
	fields, err := parseWireFields(raw)
	if err != nil {
		return DanmakuItem{}, err
	}
	var item DanmakuItem
	for _, field := range fields {
		switch field.num {
		case 1:
			if field.isBytes() {
				item.ID = field.text()
			}
		case 2:
			if field.isBytes() {
				item.Color = field.text()
			}
		case 3:
			if field.isFixed64() {
				item.Date = field.double()
			}
		case 4:
			if field.isBytes() {
				item.Text = field.text()
			}
		case 6:
			if field.isFixed64() {
				item.Time = field.double()
			}
		case 7:
			if field.isVarint() {
				item.Type = field.uint32()
			}
		}
	}
	return item, nil
}
