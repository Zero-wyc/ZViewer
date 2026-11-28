package hghub

// 插件落盘布局。
//
//	<crawlerRoot>/hghub/<meta.id>/
//	    plugin.js     转换后的脚本（可直接跑，不是原始 ESM）
//	    plugin.hpp.js 用户导入的原始 ESM，仅为便于排查与重新更新
//	    meta.json     元信息 + 启用状态 + 来源地址
//	    storage.json  hg.storage 的持久键值
//	    settings.json 用户在界面上改的值
//
// 为什么不用数据库：hg.storage 按插件总计 5 MiB、且要求「写入即持久」，用文件
// 天然满足；插件目录还能整体拷走/删掉，不牵扯 schema 迁移。清单里也没有需要
// 跨插件查询的字段，一次 List 读几个小 JSON 完全够。

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// 插件目录内的文件名。
const (
	filePlugin       = "plugin.js"
	filePluginSource = "plugin.hpp.js"
	fileMeta         = "meta.json"
	fileStorage      = "storage.json"
	fileSettings     = "settings.json"
)

// InstallRecord 是 meta.json 的内容。
type InstallRecord struct {
	Meta        Meta   `json:"meta"`
	SourceURL   string `json:"sourceUrl,omitempty"`
	Enabled     bool   `json:"enabled"`
	InstalledAt string `json:"installedAt,omitempty"`
	UpdatedAt   string `json:"updatedAt,omitempty"`
}

// storageEntry 是 hg.storage 里的一条键值。
type storageEntry struct {
	Value     json.RawMessage `json:"value"`
	ExpiresAt int64           `json:"expiresAt,omitempty"`
}

// Store 管理插件目录。所有写入走同一把锁：单进程部署，插件数量在几十的量级，
// 不需要更细的粒度。
type Store struct {
	root string
	mu   sync.Mutex
}

// NewStore 构造插件目录；root 为空表示插件库不可用（所有操作报错）。
func NewStore(root string) *Store {
	return &Store{root: strings.TrimSpace(root)}
}

// Root 返回插件根目录（为空表示不可用）。
func (s *Store) Root() string { return s.root }

// available 表示插件目录是否已配置。
func (s *Store) available() bool { return s.root != "" }

// pluginDir 拼接插件目录，并做一次越界兜底。
//
// id 已被 meta 校验限定为 [a-z0-9._-]，理论上不会带路径分隔符；这里再挡一次
// 是防御「老版本或手改 meta.json 塞进来的野 id」。
func (s *Store) pluginDir(id string) (string, error) {
	if !s.available() {
		return "", newError(CodeInternal, "插件目录不可用（找不到配置目录）")
	}
	if !pluginIDPattern.MatchString(id) {
		return "", newError(CodeInvalidArgument, "插件 id 不合法")
	}
	dir := filepath.Join(s.root, id)
	relative, err := filepath.Rel(s.root, dir)
	if err != nil || strings.HasPrefix(relative, "..") {
		return "", newError(CodeInvalidArgument, "插件 id 不合法")
	}
	return dir, nil
}

// ListIDs 列出磁盘上的插件 id（顺序稳定，便于界面展示）。
func (s *Store) ListIDs() ([]string, error) {
	if !s.available() {
		return nil, nil
	}
	entries, err := os.ReadDir(s.root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	ids := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if !pluginIDPattern.MatchString(entry.Name()) {
			continue
		}
		if _, statErr := os.Stat(filepath.Join(s.root, entry.Name(), fileMeta)); statErr != nil {
			continue
		}
		ids = append(ids, entry.Name())
	}
	sort.Strings(ids)
	return ids, nil
}

// ReadRecord 读取一个插件的安装记录。
func (s *Store) ReadRecord(id string) (*InstallRecord, error) {
	dir, err := s.pluginDir(id)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, fileMeta))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, newError(CodeNotFound, "插件未安装")
		}
		return nil, err
	}
	var record InstallRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		return nil, fmt.Errorf("插件记录损坏（%s）：%w", id, err)
	}
	return &record, nil
}

// ReadCode 读取转换后的脚本。
func (s *Store) ReadCode(id string) (string, error) {
	dir, err := s.pluginDir(id)
	if err != nil {
		return "", err
	}
	raw, err := os.ReadFile(filepath.Join(dir, filePlugin))
	if err != nil {
		if os.IsNotExist(err) {
			return "", newError(CodeNotFound, "插件文件已丢失")
		}
		return "", err
	}
	return string(raw), nil
}

// Write 落盘一个插件（覆盖语义）。code 是转换后的脚本，source 是原始 ESM。
//
// 覆盖时保留 InstalledAt、storage 与 settings —— 协议要求同 id 覆盖不丢用户数据。
func (s *Store) Write(meta Meta, code, source, sourceURL string) (*InstallRecord, error) {
	dir, err := s.pluginDir(meta.ID)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}

	// 纳秒精度：同版本覆盖（协议允许，用于作者调试）必须能区分开。
	now := time.Now().UTC().Format(time.RFC3339Nano)
	record := InstallRecord{
		Meta:        meta,
		SourceURL:   sourceURL,
		Enabled:     true,
		InstalledAt: now,
		UpdatedAt:   now,
	}
	if existing, readErr := s.readRecordUnlocked(meta.ID); readErr == nil && existing != nil {
		record.InstalledAt = existing.InstalledAt
		record.Enabled = existing.Enabled
	}

	if err := writeFileAtomic(filepath.Join(dir, filePlugin), []byte(code)); err != nil {
		return nil, err
	}
	if err := writeFileAtomic(filepath.Join(dir, filePluginSource), []byte(source)); err != nil {
		return nil, err
	}
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := writeFileAtomic(filepath.Join(dir, fileMeta), encoded); err != nil {
		return nil, err
	}
	return &record, nil
}

// SetEnabled 启用 / 停用一个插件。
func (s *Store) SetEnabled(id string, enabled bool) error {
	dir, err := s.pluginDir(id)
	if err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	record, err := s.readRecordUnlocked(id)
	if err != nil {
		return err
	}
	record.Enabled = enabled
	record.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, fileMeta), encoded)
}

// Remove 删除插件目录（连同 storage 与 settings）。
func (s *Store) Remove(id string) error {
	dir, err := s.pluginDir(id)
	if err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if _, statErr := os.Stat(dir); statErr != nil {
		if os.IsNotExist(statErr) {
			return newError(CodeNotFound, "插件未安装")
		}
		return statErr
	}
	return os.RemoveAll(dir)
}

// readRecordUnlocked 是已持锁版本的 ReadRecord。
func (s *Store) readRecordUnlocked(id string) (*InstallRecord, error) {
	dir, err := s.pluginDir(id)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, fileMeta))
	if err != nil {
		return nil, err
	}
	var record InstallRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		return nil, err
	}
	return &record, nil
}

// ---------------------------------------------------------------- hg.storage

// Storage 是一次插件存储操作的作用域。
type Storage struct {
	store  *Store
	plugin string
}

// StorageFor 返回某插件的存储操作句柄。
func (s *Store) StorageFor(plugin string) *Storage {
	return &Storage{store: s, plugin: plugin}
}

// Get 读一个键；不存在或已过期返回 nil。
func (st *Storage) Get(key string) (json.RawMessage, error) {
	st.store.mu.Lock()
	defer st.store.mu.Unlock()

	entries, err := st.load()
	if err != nil {
		return nil, err
	}
	entry, ok := entries[key]
	if !ok {
		return nil, nil
	}
	if entry.ExpiresAt > 0 && time.Now().UnixMilli() > entry.ExpiresAt {
		delete(entries, key)
		if saveErr := st.save(entries); saveErr != nil {
			return nil, saveErr
		}
		return nil, nil
	}
	return entry.Value, nil
}

// Set 写一个键；ttlSec > 0 时到期自动失效。
func (st *Storage) Set(key string, value json.RawMessage, ttlSec int64) error {
	st.store.mu.Lock()
	defer st.store.mu.Unlock()

	entries, err := st.load()
	if err != nil {
		return err
	}
	entry := storageEntry{Value: value}
	if ttlSec > 0 {
		entry.ExpiresAt = time.Now().Add(time.Duration(ttlSec) * time.Second).UnixMilli()
	}
	entries[key] = entry
	return st.save(entries)
}

// Delete 删一个键。
func (st *Storage) Delete(key string) error {
	st.store.mu.Lock()
	defer st.store.mu.Unlock()

	entries, err := st.load()
	if err != nil {
		return err
	}
	if _, ok := entries[key]; !ok {
		return nil
	}
	delete(entries, key)
	return st.save(entries)
}

// Keys 列出键；prefix 非空时按前缀过滤。
func (st *Storage) Keys(prefix string) ([]string, error) {
	st.store.mu.Lock()
	defer st.store.mu.Unlock()

	entries, err := st.load()
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(entries))
	for key := range entries {
		if prefix != "" && !strings.HasPrefix(key, prefix) {
			continue
		}
		out = append(out, key)
	}
	sort.Strings(out)
	return out, nil
}

// Clear 清空该插件的全部存储。
func (st *Storage) Clear() error {
	st.store.mu.Lock()
	defer st.store.mu.Unlock()
	return st.save(map[string]storageEntry{})
}

func (st *Storage) load() (map[string]storageEntry, error) {
	dir, err := st.store.pluginDir(st.plugin)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, fileStorage))
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]storageEntry{}, nil
		}
		return nil, err
	}
	entries := map[string]storageEntry{}
	if len(raw) == 0 {
		return entries, nil
	}
	if err := json.Unmarshal(raw, &entries); err != nil {
		// 文件被手改坏时不要连累插件运行：当作空存储，下次写入覆盖。
		return map[string]storageEntry{}, nil
	}
	return entries, nil
}

func (st *Storage) save(entries map[string]storageEntry) error {
	dir, err := st.store.pluginDir(st.plugin)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	encoded, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, fileStorage), encoded)
}

// ---------------------------------------------------------------- 用户设置

// Settings 读某插件的用户设置值（界面写入，插件只读）。
type Settings struct {
	store  *Store
	plugin string
}

// SettingsFor 返回某插件设置句柄。
func (s *Store) SettingsFor(plugin string) *Settings {
	return &Settings{store: s, plugin: plugin}
}

// Load 读全部设置值。
func (st *Settings) Load() (map[string]any, error) {
	dir, err := st.store.pluginDir(st.plugin)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(filepath.Join(dir, fileSettings))
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]any{}, nil
		}
		return nil, err
	}
	values := map[string]any{}
	if len(raw) == 0 {
		return values, nil
	}
	if err := json.Unmarshal(raw, &values); err != nil {
		return map[string]any{}, nil
	}
	return values, nil
}

// Save 写全部设置值。
func (st *Settings) Save(values map[string]any) error {
	dir, err := st.store.pluginDir(st.plugin)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(values, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, fileSettings), encoded)
}

// writeFileAtomic 先写临时文件再改名，避免半截文件被读到。
func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	temp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		os.Remove(tempName)
		return err
	}
	if err := temp.Close(); err != nil {
		os.Remove(tempName)
		return err
	}
	if err := os.Rename(tempName, path); err != nil {
		os.Remove(tempName)
		return err
	}
	return nil
}
