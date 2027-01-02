// Package anich 接入 AniCh 番剧源：配置发现、protobuf 解码、线路选择与解析。
//
// 上游是第三方聚合服务：搜索、分集、片源响应都是 protobuf，片源还会被序列化成
// JSON 数字数组；URL 在 base64 串第 4 个字符处插了一个垃圾字符。所有地址都从
// /check/api 动态获取，不写死域名。
package anich

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
)

const (
	// SourceID 是接入 ZViewer 后对外的数据源 id
	SourceID = "anich"
	// SourceName 是展示名称
	SourceName = "AniCh"
)

var (
	// ErrRateLimited 表示上游触发限流，客户端处于冷却期
	ErrRateLimited = errors.New("AniCh 请求过于频繁，请稍后再试")
	// ErrNoPlayableURL 表示上游有响应但没有可用线路
	ErrNoPlayableURL = errors.New("无法解析播放地址")
	// ErrMissingPlaybackParams 表示 episode.PlaybackParams 缺少 bangumiId / episode
	ErrMissingPlaybackParams = errors.New("缺少播放参数")
	// ErrInvalidIdentifier 表示番剧 id 不是正整数
	ErrInvalidIdentifier = errors.New("无效的番剧 ID")
)

// Config 是 GET /check/api 返回的运行时配置
//
// 只声明本包用到的字段；其余字段（updateUrl / ghproxy 等）解码时忽略
type Config struct {
	BaseURL          string   `json:"baseUrl"`
	BilibiliAPIURL   string   `json:"bilibiliApiUrl"`
	QQVideoAPIURL    string   `json:"qqVideoApiUrl"`
	DandanAPIURL     string   `json:"dandanApiUrl"`
	TorrentSearchAPI string   `json:"torrentSearchApi"`
	SyncPlayURL      string   `json:"syncPlayUrl"`
	APIS             []string `json:"apis"`
}

// Source 是可对外展示的数据源
type Source struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// SearchResult 是一条番剧搜索结果
//
// Cover / Description 用指针：上游没给时整个键消失，与 kazumi / anisubs 的 DTO 对齐
type SearchResult struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Cover       *string `json:"cover,omitempty"`
	Description *string `json:"description,omitempty"`
	Source      string  `json:"source"`
}

// Site 是分集携带的外部站点映射（供弹幕等扩展使用）
type Site struct {
	Site string `json:"site"`
	ID   string `json:"id"`
}

// Episode 是一集
type Episode struct {
	ID             string         `json:"id"`
	Title          string         `json:"title"`
	EpisodeNumber  float64        `json:"episodeNumber"`
	PlaybackParams map[string]any `json:"playbackParams"`
}

// PlaybackURL 是解析出来的可播放地址
type PlaybackURL struct {
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers,omitempty"`
	Format  string            `json:"format,omitempty"`
}

// Provider 是片源接口，与 kazumi / anisubs 的 Provider 同构
type Provider interface {
	Name() string
	Search(ctx context.Context, keyword string) ([]SearchResult, error)
	Episodes(ctx context.Context, identifier string) ([]Episode, error)
	// Lines 列出该集排序去重后的可播放线路，供前端手动选择；默认仍由 PlaybackURL 自动挑选
	Lines(ctx context.Context, episode Episode) ([]VodLineInfo, error)
	PlaybackURL(ctx context.Context, episode Episode) (*PlaybackURL, error)
}

// BangumiItem 是 /bangumi/search 解出的条目
type BangumiItem struct {
	ID            uint32
	Title         string
	Episode       uint32
	EpisodesTotal uint32
	Status        string
	Date          float64
	Image         string
	Tagline       string
}

// Rating 是分集携带的站点评分
type Rating struct {
	Site  string
	Score uint32
	Count uint32
}

// EpisodeData 是 /bangumi/episodes/{id} 解出的单集
type EpisodeData struct {
	Status   bool
	Sort     uint32
	Airdate  float64
	Duration uint32
	Sites    []Site
	Ratings  []Rating
	Image    string
	Title    string
	Overview string
	OpStart  uint32
	OpEnd    uint32
	EdStart  uint32
	EdEnd    uint32
}

// VodItem 是 /vod/{bangumiId}/{episode} 解出的单条线路
type VodItem struct {
	URL     string
	Sort    uint32
	Type    string
	Caption string
	From    string
	Title   string
}

// ParamString 从 playbackParams 读取非空字符串（缺失或非字符串返回空串）
func ParamString(params map[string]any, key string) string {
	if params == nil {
		return ""
	}
	value, ok := params[key].(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(value)
}

// ParamUint32 从 playbackParams 读取一个正整数
//
// JSON 回传数字是 float64，也可能被客户端写成字符串或整数；0、负数、小数与
// 非数字都视为缺失，调用方据此报缺少播放参数
func ParamUint32(params map[string]any, key string) (uint32, bool) {
	if params == nil {
		return 0, false
	}
	value, ok := params[key]
	if !ok || value == nil {
		return 0, false
	}
	switch typed := value.(type) {
	case float64:
		if math.IsNaN(typed) || math.IsInf(typed, 0) || typed <= 0 || typed > math.MaxUint32 || typed != math.Trunc(typed) {
			return 0, false
		}
		return uint32(typed), true
	case float32:
		if math.IsNaN(float64(typed)) || typed <= 0 || typed != float32(math.Trunc(float64(typed))) {
			return 0, false
		}
		return uint32(typed), true
	case int:
		if typed <= 0 || int64(typed) > math.MaxUint32 {
			return 0, false
		}
		return uint32(typed), true
	case int32:
		if typed <= 0 {
			return 0, false
		}
		return uint32(typed), true
	case int64:
		if typed <= 0 || typed > math.MaxUint32 {
			return 0, false
		}
		return uint32(typed), true
	case uint:
		if typed == 0 || uint64(typed) > math.MaxUint32 {
			return 0, false
		}
		return uint32(typed), true
	case uint32:
		if typed == 0 {
			return 0, false
		}
		return typed, true
	case uint64:
		if typed == 0 || typed > math.MaxUint32 {
			return 0, false
		}
		return uint32(typed), true
	case json.Number:
		parsed, err := strconv.ParseUint(strings.TrimSpace(typed.String()), 10, 32)
		if err != nil || parsed == 0 {
			return 0, false
		}
		return uint32(parsed), true
	case string:
		parsed, err := strconv.ParseUint(strings.TrimSpace(typed), 10, 32)
		if err != nil || parsed == 0 {
			return 0, false
		}
		return uint32(parsed), true
	default:
		return 0, false
	}
}
