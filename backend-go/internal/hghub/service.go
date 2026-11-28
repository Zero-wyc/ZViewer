package hghub

// 插件注册表（对齐 HPP 01 §5：同 id 覆盖、启用停用、移除）。
//
// 与 kazumi/anisubs 的「规则地址列表」不同，HPP 的单位是**插件包**：一个 id
// 一个目录，覆盖即整包替换。所以这里的清单不是从 dataSourceConfig 读，而是
// 扫插件目录；配置里只留一个总开关（见 crawler_libraries 的门面）。

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
)

// maxPluginBytes 是单个插件文件上限（HPP 01 §1：2 MiB）。
const maxPluginBytes = 2 << 20

// Plugin 是一份已安装插件的内存视图。
type Plugin struct {
	Meta    Meta
	Record  InstallRecord
	Code    string
	Enabled bool
	Source  string

	cache programCache

	// client 是插件的 HTTP 客户端：Cookie 罐按插件隔离，跨调用复用。
	clientMu sync.Mutex
	client   *httpClient

	capMu        sync.Mutex
	capabilities map[string][]string
	capErr       error
	capLoaded    bool
}

// Capabilities 返回插件实现的能力清单（首次调用会真的执行一次工厂函数）。
func (p *Plugin) Capabilities(ctx context.Context, store *Store, appVersion string) (map[string][]string, error) {
	p.capMu.Lock()
	if p.capLoaded {
		defer p.capMu.Unlock()
		return p.capabilities, p.capErr
	}
	p.capMu.Unlock()

	capabilities, err := newPluginHost(p, store, appVersion).describe(ctx)

	p.capMu.Lock()
	p.capabilities = capabilities
	p.capErr = err
	p.capLoaded = true
	p.capMu.Unlock()
	return capabilities, err
}

// Service 是 HPP 插件注册表。
type Service struct {
	store      *Store
	appVersion string

	mu      sync.Mutex
	plugins map[string]*Plugin
	loaded  bool
}

// NewService 构造服务。root 是插件根目录（为空表示不可用）。
func NewService(root, appVersion string) *Service {
	return &Service{
		store:      NewStore(root),
		appVersion: appVersion,
		plugins:    map[string]*Plugin{},
	}
}

// Root 返回插件根目录。
func (s *Service) Root() string { return s.store.Root() }

// Available 表示插件库是否可用（配置目录缺失时不可用）。
func (s *Service) Available() bool { return s.store.available() }

// refresh 重新扫描插件目录，按 UpdatedAt 决定是否丢弃编译缓存。
func (s *Service) refresh() error {
	if !s.store.available() {
		return nil
	}
	ids, err := s.store.ListIDs()
	if err != nil {
		return err
	}
	next := make(map[string]*Plugin, len(ids))
	for _, id := range ids {
		record, recordErr := s.store.ReadRecord(id)
		if recordErr != nil {
			continue
		}
		// 复用编译缓存的条件：时间戳与版本都没变。只比时间戳会在
		//「同一时刻同版本覆盖」时留下旧 meta（实测踩过）。
		if existing, ok := s.plugins[id]; ok &&
			existing.Record.UpdatedAt == record.UpdatedAt &&
			existing.Meta.Version == record.Meta.Version {
			existing.Record = *record
			existing.Enabled = record.Enabled
			next[id] = existing
			continue
		}
		code, codeErr := s.store.ReadCode(id)
		if codeErr != nil {
			continue
		}
		next[id] = &Plugin{
			Meta:    record.Meta,
			Record:  *record,
			Code:    code,
			Enabled: record.Enabled,
			Source:  record.SourceURL,
		}
	}
	s.plugins = next
	s.loaded = true
	return nil
}

// ensureLoaded 首次访问时扫描目录。
func (s *Service) ensureLoaded() error {
	if s.loaded {
		return nil
	}
	return s.refresh()
}

// Reload 丢弃内存视图（导入 / 删除后调用）。
func (s *Service) Reload() {
	s.mu.Lock()
	s.plugins = map[string]*Plugin{}
	s.loaded = false
	s.mu.Unlock()
}

// List 返回全部已安装插件（含停用的，顺序按 id 稳定）。
func (s *Service) List() ([]*Plugin, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoaded(); err != nil {
		return nil, err
	}
	out := make([]*Plugin, 0, len(s.plugins))
	for _, plugin := range s.plugins {
		out = append(out, plugin)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Meta.ID < out[j].Meta.ID })
	return out, nil
}

// Get 取一个启用的插件；停用或不存在返回 nil。
func (s *Service) Get(id string) (*Plugin, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoaded(); err != nil {
		return nil, err
	}
	plugin := s.plugins[strings.TrimSpace(id)]
	if plugin == nil || !plugin.Enabled {
		return nil, nil
	}
	return plugin, nil
}

// GetAny 取插件（不过滤启用状态），用于插件管理界面。
func (s *Service) GetAny(id string) (*Plugin, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureLoaded(); err != nil {
		return nil, err
	}
	return s.plugins[strings.TrimSpace(id)], nil
}

// ImportResult 是一次导入的结果。
type ImportResult struct {
	Plugin       *Plugin
	Capabilities map[string][]string
	Warnings     []string
}

// Preview 只解析元信息，不落盘（导入前的干跑）。
func Preview(source string) (Meta, error) {
	meta, _, err := readPluginMeta(source)
	if err != nil {
		return Meta{}, err
	}
	return meta, nil
}

// Import 安装（或覆盖）一个插件。
//
// 覆盖语义按协议：同版本直接覆盖，低版本也允许（用户自己选的），用户数据保留。
func (s *Service) Import(ctx context.Context, source, sourceURL string) (*ImportResult, error) {
	if !s.store.available() {
		return nil, newError(CodeInternal, "插件目录不可用")
	}
	if len(source) > maxPluginBytes {
		return nil, newError(CodeInvalidArgument, "插件文件超过 2 MiB 上限")
	}

	meta, code, err := readPluginMeta(source)
	if err != nil {
		return nil, newError(CodeInvalidArgument, err.Error())
	}

	record, err := s.store.Write(meta, code, source, sourceURL)
	if err != nil {
		return nil, newError(CodeInternal, "插件写入失败："+err.Error())
	}
	_ = record

	// 必须重扫：只删内存条目而不重建，loaded 仍是 true，下一次 GetAny 会命中
	// 「缓存里没有 + 不重扫 = 不存在」的死角，第二次导入直接报「读不回来」。
	s.mu.Lock()
	refreshErr := s.refresh()
	s.mu.Unlock()
	if refreshErr != nil {
		return nil, newError(CodeInternal, "插件目录读取失败："+refreshErr.Error())
	}

	plugin, err := s.GetAny(meta.ID)
	if err != nil || plugin == nil {
		return nil, newError(CodeInternal, "插件刚写入却读不回来")
	}

	result := &ImportResult{Plugin: plugin}
	capabilities, capErr := plugin.Capabilities(ctx, s.store, s.appVersion)
	if capErr != nil {
		// 初始化失败不回滚：文件保留，用户能看到原因并重试（协议 01 §3）。
		result.Warnings = append(result.Warnings, "插件初始化失败："+capErr.Error())
	} else {
		result.Capabilities = capabilities
		if meta.IsResolver() {
			if _, ok := capabilities["resolver"]; !ok {
				result.Warnings = append(result.Warnings, "该插件声明是解析器，但没有实现 resolver.resolve")
			}
		} else if _, ok := capabilities["media"]; !ok {
			result.Warnings = append(result.Warnings, "该插件没有实现 media 能力，只能用于搜索之外的高级入口")
		}
	}
	_ = record
	return result, nil
}

// SetEnabled 启用 / 停用插件。
func (s *Service) SetEnabled(id string, enabled bool) error {
	if err := s.store.SetEnabled(id, enabled); err != nil {
		return err
	}
	s.mu.Lock()
	if plugin, ok := s.plugins[id]; ok {
		plugin.Enabled = enabled
		plugin.Record.Enabled = enabled
	}
	s.mu.Unlock()
	return nil
}

// Remove 删除插件及其存储 / 设置。
func (s *Service) Remove(id string) error {
	if err := s.store.Remove(id); err != nil {
		return err
	}
	s.mu.Lock()
	delete(s.plugins, id)
	s.mu.Unlock()
	return nil
}

// SetSettings 保存用户为该插件设置的值。
func (s *Service) SetSettings(id string, values map[string]any) error {
	if _, err := s.GetAny(id); err != nil {
		return err
	}
	return s.store.SettingsFor(id).Save(values)
}

// Settings 读用户为该插件设置的值。
func (s *Service) Settings(id string) (map[string]any, error) {
	return s.store.SettingsFor(id).Load()
}

// newPluginHost 按当前设置拼一次调用的运行环境。
func newPluginHost(plugin *Plugin, store *Store, appVersion string) *pluginHost {
	settings, _ := store.SettingsFor(plugin.Meta.ID).Load()
	return &pluginHost{
		meta:       plugin.Meta,
		code:       plugin.Code,
		cache:      &plugin.cache,
		client:     pluginClient(plugin),
		storage:    store.StorageFor(plugin.Meta.ID),
		settings:   settings,
		appVersion: appVersion,
	}
}

// pluginClient 取插件的 HTTP 客户端（懒创建，保证 Cookie 罐跨调用复用）。
func pluginClient(plugin *Plugin) *httpClient {
	plugin.clientMu.Lock()
	defer plugin.clientMu.Unlock()
	if plugin.client == nil {
		plugin.client = newHTTPClient()
	}
	return plugin.client
}

// fetchPluginSource 下载插件源码（URL 导入）。
func FetchSource(ctx context.Context, rawURL string) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSpace(rawURL), nil)
	if err != nil {
		return "", newError(CodeInvalidArgument, "插件地址不合法")
	}
	request.Header.Set("User-Agent", defaultUserAgent)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return "", newError(CodeNetwork, "下载插件失败："+err.Error())
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return "", newError(CodeNetwork, fmt.Sprintf("下载插件失败：HTTP %d", response.StatusCode))
	}
	body := make([]byte, 0, 64<<10)
	buffer := make([]byte, 32<<10)
	for {
		read, readErr := response.Body.Read(buffer)
		if read > 0 {
			body = append(body, buffer[:read]...)
			if len(body) > maxPluginBytes {
				return "", newError(CodeInvalidArgument, "插件文件超过 2 MiB 上限")
			}
		}
		if readErr != nil {
			break
		}
	}
	return string(body), nil
}
