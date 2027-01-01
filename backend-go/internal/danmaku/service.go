package danmaku

import (
	"zviewer/backend/internal/anich"
	"zviewer/backend/internal/bilibili"
)

// 弹幕源注册表。
//
// 五个源都是内置的（不像动漫源那样来自配置），顺序即 /sources 的返回顺序；
// order 用切片而不是 map，因为前端按这个顺序渲染下拉框

// Service 是弹幕源注册表
type Service struct {
	bili      *bilibili.Service
	providers map[string]Provider
	order     []string
}

// NewService 构造注册表
//
// anichClient 可选：传入时 AniCh 弹幕源与片源共用同一个客户端，共享配置缓存与
// 429 冷却；不传则弹幕源自建客户端
func NewService(bili *bilibili.Service, anichClient ...*anich.Client) *Service {
	client := anich.NewClient()
	if len(anichClient) > 0 && anichClient[0] != nil {
		client = anichClient[0]
	}
	service := &Service{
		bili:      bili,
		providers: make(map[string]Provider, 5),
		order:     make([]string, 0, 5),
	}
	for _, entry := range []struct {
		id       string
		provider Provider
	}{
		{"bilibili-video", &biliVideoProvider{bili: bili}},
		{"bilibili-bangumi", &biliBangumiProvider{bili: bili}},
		{"bahamut", &bahamutProvider{}},
		{"dandanplay", &dandanplayProvider{}},
		{"anich", newAnichProvider(client)},
	} {
		service.providers[entry.id] = entry.provider
		service.order = append(service.order, entry.id)
	}
	return service
}

// Get 按 id 取 provider；不存在返回 nil
func (s *Service) Get(id string) Provider {
	return s.providers[id]
}

// List 列出全部弹幕源
func (s *Service) List() []Source {
	sources := make([]Source, 0, len(s.order))
	for _, id := range s.order {
		sources = append(sources, Source{ID: id, Name: s.providers[id].Name()})
	}
	return sources
}

// 编译期确认五个实现都满足接口；AniCh 只按原始关键词搜索
var (
	_ Provider              = (*biliVideoProvider)(nil)
	_ Provider              = (*biliBangumiProvider)(nil)
	_ Provider              = (*bahamutProvider)(nil)
	_ Provider              = (*dandanplayProvider)(nil)
	_ Provider              = (*anichProvider)(nil)
	_ SingleKeywordSearcher = (*anichProvider)(nil)
)
