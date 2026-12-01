package bilibili

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// DanmakuItem 是一条弹幕
type DanmakuItem struct {
	ID       string  `json:"id"`
	Content  string  `json:"content"`
	Time     float64 `json:"time"`
	Mode     int     `json:"mode"`
	Color    int     `json:"color"`
	Size     int     `json:"size"`
	SendTime *int64  `json:"sendTime,omitempty"`
}

// danmakuItemRe 匹配 <d p="参数串">正文</d>
//
// 正文限定 [^<]*：B站 会下发 &lt; 之类的转义，出现裸 < 说明 XML 已损坏，
// 此时宁可漏一条也不要把后续标签吞进正文
var danmakuItemRe = regexp.MustCompile(`<d p="([^"]+)">([^<]*)</d>`)

// GetDanmaku 拉取并解析 B站 弹幕 XML
//
// cid 是视频分 P 的 cid，不是 aid，也不是 bvid
func (s *Service) GetDanmaku(ctx context.Context, cid int64) ([]DanmakuItem, error) {
	url := "https://api.bilibili.com/x/v1/dm/list.so?oid=" + strconv.FormatInt(cid, 10)
	body, _, err := s.Client.FetchRaw(ctx, url, FetchOptions{})
	if err != nil {
		var se *StatusError
		if errors.As(err, &se) {
			// 该文案会被前端直接展示
			return nil, fmt.Errorf("获取 B站 弹幕失败 [%d]", se.Code)
		}
		return nil, err
	}
	return ParseDanmakuXML(string(body)), nil
}

// ParseDanmakuXML 从弹幕 XML 文本里抽出弹幕列表，导出以便单测
//
// 真实响应受 CDN 缓存影响、内容不稳定，不能当断言基准
func ParseDanmakuXML(xml string) []DanmakuItem {
	matches := danmakuItemRe.FindAllStringSubmatch(xml, -1)
	items := make([]DanmakuItem, 0, len(matches))
	nowMillis := int64(-1)
	for _, m := range matches {
		parts := strings.Split(m[1], ",")
		if len(parts) < 4 {
			continue
		}
		// p 属性字段序：time,mode,size,color,sendTime,pool,userHash,dmid
		sendTime := (*int64)(nil)
		if len(parts) > 4 && parts[4] != "" {
			if v, ok := parseIntSafe(parts[4]); ok {
				// 解析失败时留 nil 而不是 0，0 会被前端显示成 1970 年
				sendTime = &v
			}
		}
		id := ""
		if len(parts) > 7 {
			id = parts[7]
		}
		if id == "" {
			// 缺 dmid 时用时间戳加序号充当 ID，保证 key 唯一
			if nowMillis < 0 {
				nowMillis = time.Now().UnixMilli()
			}
			id = strconv.FormatInt(nowMillis, 10) + "-" + strconv.Itoa(len(items))
		}
		items = append(items, DanmakuItem{
			ID:       id,
			Content:  decodeXMLEntities(m[2]),
			Time:     parseFloatSafe(parts[0]),
			Mode:     parseIntOrZero(parts[1]),
			Size:     parseIntOrZero(parts[2]),
			Color:    parseIntOrZero(parts[3]),
			SendTime: sendTime,
		})
	}
	return items
}

// decodeXMLEntities 解码五个基础实体
//
// &amp; 必须最先替换，所以 &amp;lt; 会二次解码成 <，上屏文案依赖这一行为
func decodeXMLEntities(s string) string {
	if !strings.Contains(s, "&") {
		return s
	}
	r := strings.NewReplacer(
		"&amp;", "&",
		"&lt;", "<",
		"&gt;", ">",
		"&quot;", `"`,
		"&#39;", "'",
	)
	return r.Replace(s)
}

// parseIntSafe 解析十进制整数，非纯数字串返回 false
func parseIntSafe(s string) (int64, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

func parseIntOrZero(s string) int {
	if v, ok := parseIntSafe(s); ok {
		return int(v)
	}
	return 0
}

// parseFloatSafe 解析浮点数，失败返回 0
func parseFloatSafe(s string) float64 {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return v
}
