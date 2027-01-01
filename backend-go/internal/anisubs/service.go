package anisubs

import (
	"context"
	"encoding/json"
	"log"
	"regexp"
	"strings"
	"sync"

	"zviewer/backend/internal/store"
)

// legacyProviderID 匹配多订阅加后缀之前的 id：ani_subs_<factory>_<index>
// 老影片的 sourceMeta.sourceId 存的是这种 id，要靠它找回 provider
var legacyProviderID = regexp.MustCompile(`^ani_subs_[^_]+_[0-9]+$`)

// provider 注册表

// SourceInfo 是 /sources 下发的一条
type SourceInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Service 是 ani-subs 数据源注册表
type Service struct {
	settings *store.Settings

	mu        sync.Mutex
	providers []builtProvider
	hash      string
	// loaded 区分还没构建过与构建出来是空的，空注册表不缓存，下次请求重试
	loaded bool

	// aggregateMu 与 aggregateInflight 是聚合搜索的单飞表，键为关键词，见 aggregate.go
	aggregateMu       sync.Mutex
	aggregateInflight map[string]*aggregateCall
}

// NewService 构造服务
func NewService(settings *store.Settings) *Service {
	return &Service{settings: settings}
}

// dataSourceConfig 是 settings 里与 anisubs 相关的那部分
type dataSourceConfig struct {
	AniSubsSubscriptions []string `json:"aniSubsSubscriptions"`
}

// subscriptions 读取订阅 URL 列表，没有隐式默认：空配置就是没有源
//
// 内置订阅由管理页的「热门推荐」显式列出，点一下才写进配置
func subscriptions(raw json.RawMessage) []string {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var config dataSourceConfig
	if err := json.Unmarshal(raw, &config); err != nil {
		return nil
	}
	urls := make([]string, 0, len(config.AniSubsSubscriptions))
	for _, item := range config.AniSubsSubscriptions {
		if item != "" {
			urls = append(urls, item)
		}
	}
	return urls
}

// load 读取配置并按需重建注册表
func (s *Service) load(ctx context.Context) []builtProvider {
	raw := json.RawMessage(nil)
	if settings, err := s.settings.Get(ctx); err != nil {
		log.Printf("[anisubs] 读取系统设置失败: %v", err)
	} else if settings != nil {
		raw = settings.DataSourceConfig
	}
	hash := string(raw)

	s.mu.Lock()
	if s.loaded && len(s.providers) > 0 && s.hash == hash {
		providers := s.providers
		s.mu.Unlock()
		return providers
	}
	s.mu.Unlock()

	built := buildProviders(ctx, subscriptions(raw))

	s.mu.Lock()
	s.providers = built
	s.hash = hash
	s.loaded = true
	s.mu.Unlock()
	return built
}

// List 列出所有数据源，顺序即订阅内顺序
func (s *Service) List(ctx context.Context) []SourceInfo {
	providers := s.load(ctx)
	sources := make([]SourceInfo, 0, len(providers))
	for _, provider := range providers {
		sources = append(sources, SourceInfo{ID: provider.ID, Name: provider.Provider.Name()})
	}
	return sources
}

// Get 按 id 取数据源；未知 id 返回 nil，路由层据此回 400「未知的数据源」
func (s *Service) Get(ctx context.Context, id string) Provider {
	providers := s.load(ctx)
	for _, provider := range providers {
		if provider.ID == id {
			return provider.Provider
		}
	}
	// 老影片：sourceMeta 存的是旧版按下标生成的 id（ani_subs_<factory>_<index>），
	// 改稳定 id 后要靠 LegacyID 找回；多个候选取最后一个，与旧版「后订阅覆盖先订阅」一致
	var found Provider
	for _, provider := range providers {
		if provider.LegacyID != "" && provider.LegacyID == id {
			found = provider.Provider
		}
	}
	if !legacyProviderID.MatchString(id) {
		return found
	}
	for _, provider := range providers {
		legacy := provider.LegacyID
		if legacy == "" {
			legacy = provider.ID
		}
		base := legacy
		if idx := strings.LastIndex(base, "_"); idx > 0 && len(base)-idx == 9 {
			base = base[:idx]
		}
		if base == id {
			found = provider.Provider
		}
	}
	return found
}

// ImportConfig 是编译成本地规则用的源配置快照
//
// 只覆盖 web-selector 源，RSS 源没有选择器，编译不出类目结构
type ImportConfig struct {
	ID     string
	Name   string
	Config *SearchConfig
}

// ImportConfigs 返回可编译成规则的源配置
//
// 走注册表而不是 dataSourceConfig 里的地址：内置订阅没有地址，解析后的源只在注册表里，
// 界面上的「导入这一条」因此对内置源同样可用
func (s *Service) ImportConfigs(ctx context.Context) []ImportConfig {
	providers := s.load(ctx)
	out := make([]ImportConfig, 0, len(providers))
	for _, item := range providers {
		provider, ok := item.Provider.(*webSelectorProvider)
		if !ok || provider.config == nil {
			continue
		}
		out = append(out, ImportConfig{ID: item.ID, Name: provider.Name(), Config: provider.config})
	}
	return out
}
