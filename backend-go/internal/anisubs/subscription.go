package anisubs

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
)

// 订阅获取与 provider 构建

// 内置订阅副本，与旧版 default-*.json 逐字节相同（含 UTF-8 BOM）
// 订阅本体在 Cloudflare 后面，远程拉取失败时用它作为最后的订阅源；更新时一并替换
//
//go:embed data/default-css1.json
var defaultCSS1 []byte

//go:embed data/default-bt1.json
var defaultBT1 []byte

// decodeSubscription 解析订阅 JSON，容忍 UTF-8 BOM
//
// json.Unmarshal 不跳过 BOM，两份内置订阅都带 BOM，读之前要先剥
func decodeSubscription(body string) (*Subscription, error) {
	trimmed := bytes.TrimPrefix([]byte(body), []byte{0xEF, 0xBB, 0xBF})
	var subscription Subscription
	if err := json.Unmarshal(trimmed, &subscription); err != nil {
		return nil, err
	}
	if len(subscription.MediaSources) == 0 && subscription.ExportedMediaSourceDataList == nil {
		// 官方订阅仓库同时发布单源文件（subs/web/tN/xx.json），形状是裸的 MediaSource：
		// factoryId + version + arguments，没有订阅外壳。当作只含一个源的订阅收下，
		// 用户就能只订阅某一个番剧源，而不是被迫一次加载整份 css1/bt1
		var single MediaSource
		if err := json.Unmarshal(trimmed, &single); err == nil &&
			single.FactoryID != "" && single.Arguments.Name != "" &&
			single.Arguments.SearchConfig != nil {
			subscription.MediaSources = []MediaSource{single}
			subscription.SingleSource = true
		}
	}
	return &subscription, nil
}

var (
	fallbackOnce sync.Once
	fallbackCSS1 *Subscription
	fallbackBT1  *Subscription
)

// localFallback 按 URL 取内置订阅副本，比较前去掉 query 与 fragment
func localFallback(rawURL string) *Subscription {
	fallbackOnce.Do(func() {
		fallbackCSS1, _ = decodeSubscription(string(defaultCSS1))
		fallbackBT1, _ = decodeSubscription(string(defaultBT1))
	})
	clean := rawURL
	if idx := strings.IndexAny(clean, "?#"); idx >= 0 {
		clean = clean[:idx]
	}
	switch clean {
	case "https://sub.creamycake.org/v1/css1.json":
		return fallbackCSS1
	case "https://sub.creamycake.org/v1/bt1.json":
		return fallbackBT1
	}
	return nil
}

// unavailableDefaultSources 是官方在线订阅里已知连不上的源
//
// 2027-01-01 重新审计：上一轮屏蔽的 6 个源（稀饭动漫、E-ACG、去看吧、新优酷、hanime1 1080p/720p）
// 在线订阅已恢复且实测可用，全部放行；风车影视已被上游下架。目前没有需要硬编码屏蔽的源，
// 保留空表以便后续再发现失效源时补录
var unavailableDefaultSources = map[string]struct{}{}

// DefaultSourceOverride 对官方订阅做兼容性修正
//
// 只做两件事：丢弃 css1 里已知不可用的源；给 TvTFun 补上封面与分集选择器并改成 no-channel。
// 返回 nil 表示该源要跳过
//
// bt1 的条目是 .torrent/magnet，浏览器播不了；内置订阅取消后用户必须显式添加，
// 主动加了就尊重选择，BT 源只用于检索资源
func DefaultSourceOverride(rawURL string, source MediaSource) *MediaSource {
	clean := rawURL
	if idx := strings.IndexAny(clean, "?#"); idx >= 0 {
		clean = clean[:idx]
	}
	if clean != "https://sub.creamycake.org/v1/css1.json" {
		return &source
	}
	if _, blocked := unavailableDefaultSources[source.Arguments.Name]; blocked {
		return nil
	}
	if source.Arguments.Name != "TvTFun" || source.Arguments.SearchConfig == nil {
		return &source
	}

	patch := *source.Arguments.SearchConfig
	jsonPath := SubjectFormatJSONPathIndexed{SelectCovers: "$.data.videos[*].pic"}
	if patch.SelectorSubjectFormatJSONPathIndexed != nil {
		jsonPath = *patch.SelectorSubjectFormatJSONPathIndexed
		jsonPath.SelectCovers = "$.data.videos[*].pic"
	}
	patch.SelectorSubjectFormatJSONPathIndexed = &jsonPath
	patch.ChannelFormatID = "no-channel"
	patch.SelectorChannelFormatNoChannel = &ChannelFormatNoChannel{
		SelectEpisodes:           `a[href*="/play?source="]`,
		MatchEpisodeSortFromName: `第\s*(?<ep>\d+)\s*集`,
	}

	patched := source
	patched.Arguments.SearchConfig = &patch
	return &patched
}

// builtProvider 是一个构建好的数据源
type builtProvider struct {
	ID       string
	Provider Provider
	// LegacyID 是旧版按下标生成的 id（ani_subs_<factory>_<index> + 可选订阅后缀）。
	// 已加入房间的影片 sourceMeta.sourceId 存的是它，只用于按 id 找回源
	LegacyID string
}

// stableSourceID 取上游给的稳定 slug；含不安全字符时退回空串按下标生成
func stableSourceID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	for i := 0; i < len(trimmed); i++ {
		char := trimmed[i]
		switch {
		case char >= 'a' && char <= 'z', char >= 'A' && char <= 'Z',
			char >= '0' && char <= '9', char == '-', char == '_', char == '.':
		default:
			return ""
		}
	}
	return trimmed
}

// buildProviderFromMediaSource 从单个媒体源构建 provider，不支持的 factory 返回 nil
//
// idSuffix 必须在构造 provider 之前拼好：provider 自己记着 sourceID，搜索结果的 Source
// 取自它，只改 builtProvider.ID 会让注册表 id 与结果里的 source 不一致
func buildProviderFromMediaSource(source *MediaSource, index int, idSuffix string) *builtProvider {
	name := source.Arguments.Name
	// 上游稳定 id 优先，订阅增删重排不会漂移；没有 id 的老订阅仍用下标
	legacyID := "ani_subs_" + source.FactoryID + "_" + strconv.Itoa(index) + idSuffix
	id := legacyID
	if stable := stableSourceID(source.ID); stable != "" {
		id = "ani_subs_" + source.FactoryID + "_" + stable + idSuffix
	}

	config := source.Arguments.SearchConfig
	if config == nil {
		return nil
	}
	switch source.FactoryID {
	case "rss":
		if config.SearchURL == "" {
			return nil
		}
		return &builtProvider{ID: id, LegacyID: legacyID, Provider: NewRSSProvider(id, name, config.SearchURL)}
	case "web-selector":
		return &builtProvider{ID: id, LegacyID: legacyID, Provider: NewWebSelectorProvider(id, name, config)}
	case "json-api":
		provider := NewJSONAPIProvider(id, name, config)
		if provider == nil {
			return nil
		}
		return &builtProvider{ID: id, LegacyID: legacyID, Provider: provider}
	}
	return nil
}

// BuildProvidersFromSubscription 把一个订阅展开成 provider 列表，保持订阅内顺序
//
// 沿用只有单源文件才加订阅后缀的行为；注册表构建走 buildProvidersFromSubscription，
// 多订阅时会打开 suffixAll
func BuildProvidersFromSubscription(subscription *Subscription, transform func(string, MediaSource) *MediaSource, sourceURL string) []builtProvider {
	return buildProvidersFromSubscription(subscription, transform, sourceURL, false)
}

// buildProvidersFromSubscription 展开订阅，suffixAll 时给每个源加订阅地址后缀
//
// 单个订阅保持 ani_subs_<factory>_<index>，已加入房间的影片把 id 存进 sourceMeta，
// 改了会失联。多订阅时 index 在每个订阅内从 0 重算，同序号源会撞 id 并互相覆盖，
// 所以全部带订阅级后缀；后缀由地址决定，同一地址每次启动相同
func buildProvidersFromSubscription(subscription *Subscription, transform func(string, MediaSource) *MediaSource, sourceURL string, suffixAll bool) []builtProvider {
	providers := make([]builtProvider, 0, 16)
	sources := subscription.Sources()
	if len(sources) == 0 {
		return providers
	}
	idSuffix := ""
	if subscription.SingleSource || suffixAll {
		idSuffix = "_" + subscriptionIDSuffix(sourceURL)
	}
	for index, source := range sources {
		normalized := &source
		if transform != nil {
			normalized = transform(sourceURL, source)
		}
		if normalized == nil {
			continue
		}
		built := buildProviderFromMediaSource(normalized, index, idSuffix)
		if built == nil {
			continue
		}
		providers = append(providers, *built)
	}
	return providers
}

// subscriptionIDSuffix 用订阅地址给 provider 生成稳定后缀，同一地址每次启动都一样
func subscriptionIDSuffix(sourceURL string) string {
	sum := sha256.Sum256([]byte(sourceURL))
	return fmt.Sprintf("%x", sum[:4])
}

// buildProviders 拉取所有订阅并构建注册表，单个订阅失败只跳过它
func buildProviders(ctx context.Context, urls []string) []builtProvider {
	providers := make([]builtProvider, 0, 32)
	seen := make(map[string]struct{}, 32)
	configured := 0
	for _, rawURL := range urls {
		if strings.TrimSpace(rawURL) != "" {
			configured++
		}
	}
	// 只有一份订阅时保留历史 id；多份订阅必须加后缀，否则同序号源互相覆盖
	suffixAll := configured > 1
	for _, rawURL := range urls {
		if strings.TrimSpace(rawURL) == "" {
			continue
		}
		subscription, err := FetchSubscription(ctx, rawURL)
		if err != nil {
			continue
		}
		for _, built := range buildProvidersFromSubscription(subscription, DefaultSourceOverride, rawURL, suffixAll) {
			// 后者覆盖前者，但保留首次出现的位置
			if _, exists := seen[built.ID]; exists {
				for i := range providers {
					if providers[i].ID == built.ID {
						providers[i] = built
						break
					}
				}
				continue
			}
			seen[built.ID] = struct{}{}
			providers = append(providers, built)
		}
	}
	return providers
}
