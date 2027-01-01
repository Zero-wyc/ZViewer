package anich

import (
	"context"
	"errors"
	"strings"
)

// Service 是 AniCh 单源注册表：对外暴露源列表与 Provider，供 API 层取用
type Service struct {
	client   *Client
	provider Provider
}

// NewService 构造服务
func NewService() *Service {
	client := NewClient()
	return &Service{
		client:   client,
		provider: NewProvider(client),
	}
}

// List 列出可用数据源
func (s *Service) List(ctx context.Context) ([]Source, error) {
	if s == nil || s.provider == nil {
		return []Source{}, nil
	}
	return []Source{{ID: SourceID, Name: SourceName}}, nil
}

// Get 按 id 取 Provider；不存在返回 nil
func (s *Service) Get(ctx context.Context, id string) (Provider, error) {
	if s == nil || s.provider == nil {
		return nil, nil
	}
	if strings.TrimSpace(id) != SourceID {
		return nil, nil
	}
	return s.provider, nil
}

// Client 暴露底层客户端，供后续弹幕 provider 复用同一套配置与限流冷却
func (s *Service) Client() *Client {
	if s == nil {
		return nil
	}
	return s.client
}

// SearchTorrents 调配置里的 BT 资源搜索节点
func (s *Service) SearchTorrents(ctx context.Context, keyword string, subgroup, typ int) (*TorrentResult, error) {
	if s == nil || s.client == nil {
		return nil, errors.New("AniCh 服务未初始化")
	}
	return s.client.SearchTorrents(ctx, keyword, subgroup, typ)
}

// ResolveApplink 把外部站点 ID 解析为 AniCh 番剧或搜索建议
func (s *Service) ResolveApplink(ctx context.Context, site, id string) (*ApplinkResult, error) {
	if s == nil || s.client == nil {
		return nil, errors.New("AniCh 服务未初始化")
	}
	return s.client.ResolveApplink(ctx, site, id)
}
