package hghub

// 插件元信息（HPP 01 §2）与导入校验。
//
// meta 必须在**不调用工厂函数**的前提下就能读到——宿主靠它做导入、列表、线路
// 展示。所以这里单独起一个干净 runtime 求值：不注入 hg，不跑插件逻辑。

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/dop251/goja"
)

// metaTimeout 是顶层求值预算（对齐 HPP 01 §3：模块顶层求值与元信息检查共 5 秒）。
const metaTimeout = 5 * time.Second

// SettingField 是插件声明的用户设置项。
type SettingField struct {
	Key         string          `json:"key"`
	Type        string          `json:"type"`
	Label       string          `json:"label"`
	Description string          `json:"description,omitempty"`
	Default     any             `json:"default,omitempty"`
	Placeholder string          `json:"placeholder,omitempty"`
	Min         *float64        `json:"min,omitempty"`
	Max         *float64        `json:"max,omitempty"`
	Options     []SettingOption `json:"options,omitempty"`
}

// SettingOption 是 select 的候选项。
type SettingOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// Requirement 是插件声明必需的宿主能力。
type Requirement struct {
	Type string `json:"type"`
	Name string `json:"name"`
}

// Meta 是插件元信息。
type Meta struct {
	ID                string             `json:"id"`
	Name              string             `json:"name"`
	Version           string             `json:"version"`
	Protocol          int                `json:"protocol"`
	Description       string             `json:"description,omitempty"`
	Author            string             `json:"author,omitempty"`
	Homepage          string             `json:"homepage,omitempty"`
	UpdateURL         string             `json:"updateUrl,omitempty"`
	Kind              string             `json:"kind,omitempty"`
	Matches           []string           `json:"matches,omitempty"`
	DefaultHeaders    map[string]string  `json:"defaultHeaders,omitempty"`
	Timeouts          map[string]float64 `json:"timeouts,omitempty"`
	Features          []string           `json:"features,omitempty"`
	Requires          []Requirement      `json:"requires,omitempty"`
	AllowInsecureHTTP bool               `json:"allowInsecureHttp,omitempty"`
	LinkDomains       []string           `json:"linkDomains,omitempty"`
	Mature            bool               `json:"mature,omitempty"`
	Settings          []SettingField     `json:"settings,omitempty"`
}

var (
	pluginIDPattern      = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	pluginVersionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
)

// IsResolver 表示这是一个解析器插件（只处理播放页，不提供内容列表）。
func (m Meta) IsResolver() bool { return m.Kind == KindResolver }

// DisplayKind 把空 kind 归一成 source。
func (m Meta) DisplayKind() string {
	if m.Kind == "" {
		return KindSource
	}
	return m.Kind
}

// readPluginMeta 求值插件源码并取出 meta。
//
// 返回转换后的脚本：导入流程紧接着要用它落盘，避免再转一次。
func readPluginMeta(source string) (Meta, string, error) {
	code, err := transformPluginSource(source)
	if err != nil {
		return Meta{}, "", err
	}

	vm := goja.New()
	timer := time.AfterFunc(metaTimeout, func() {
		vm.Interrupt("插件元信息求值超时")
	})
	defer timer.Stop()

	if _, runErr := vm.RunString(code); runErr != nil {
		return Meta{}, "", fmt.Errorf("插件无法求值：%s", jsErrorText(runErr))
	}

	exported := vm.Get(hppGlobalName)
	if exported == nil || goja.IsUndefined(exported) || goja.IsNull(exported) {
		return Meta{}, "", fmt.Errorf("插件没有导出任何内容（应导出 meta 与 default）")
	}
	metaValue := exported.ToObject(vm).Get("meta")
	if metaValue == nil || goja.IsUndefined(metaValue) || goja.IsNull(metaValue) {
		return Meta{}, "", fmt.Errorf("插件没有导出 meta")
	}

	text, err := stringifyJSON(vm, metaValue)
	if err != nil {
		return Meta{}, "", fmt.Errorf("meta 无法序列化：%w", err)
	}
	var meta Meta
	if err := json.Unmarshal([]byte(text), &meta); err != nil {
		return Meta{}, "", fmt.Errorf("meta 结构不对：%w", err)
	}
	if err := meta.validate(); err != nil {
		return Meta{}, "", err
	}
	return meta, code, nil
}

// validate 校验元信息的必需字段与取值。
//
// 只校验「宿主必须拒绝」的那些：缺 id/name/version、协议主版本不匹配、
// 解析器没声明 matches。其余字段宽松处理，符合协议的「宽进」原则。
func (m *Meta) validate() error {
	m.ID = strings.TrimSpace(m.ID)
	m.Name = strings.TrimSpace(m.Name)
	m.Version = strings.TrimSpace(m.Version)
	m.Kind = strings.TrimSpace(m.Kind)

	if !pluginIDPattern.MatchString(m.ID) {
		return fmt.Errorf("meta.id 不合法（小写字母、数字、. _ -，≤64 字符）：%q", m.ID)
	}
	if m.Name == "" {
		return fmt.Errorf("meta.name 不能为空")
	}
	if len([]rune(m.Name)) > 60 {
		m.Name = string([]rune(m.Name)[:60])
	}
	if !pluginVersionPattern.MatchString(m.Version) {
		return fmt.Errorf("meta.version 必须是三段数字版本号（如 1.2.0），实际 %q", m.Version)
	}
	if m.Protocol != 1 {
		return fmt.Errorf("插件协议主版本为 %d，本机只支持 1", m.Protocol)
	}
	switch m.Kind {
	case "", KindSource:
		m.Kind = KindSource
	case KindResolver:
		if len(m.Matches) == 0 {
			return fmt.Errorf("解析器插件必须在 meta.matches 里声明能处理的站点")
		}
	default:
		return fmt.Errorf("meta.kind 只能是 source 或 resolver，实际 %q", m.Kind)
	}
	for _, pattern := range m.Matches {
		if strings.TrimSpace(pattern) == "" {
			return fmt.Errorf("meta.matches 里有空项")
		}
	}
	if len([]rune(m.Description)) > 500 {
		m.Description = string([]rune(m.Description)[:500])
	}
	seen := map[string]bool{}
	for _, field := range m.Settings {
		if strings.TrimSpace(field.Key) == "" {
			return fmt.Errorf("meta.settings 里有空 key")
		}
		if seen[field.Key] {
			return fmt.Errorf("meta.settings 的 key 重复：%s", field.Key)
		}
		seen[field.Key] = true
	}
	return nil
}

// Manifest 是插件列表文件（HPP 01 §4），用于批量导入。
type Manifest struct {
	Name        string          `json:"name,omitempty"`
	Description string          `json:"description,omitempty"`
	Plugins     []ManifestEntry `json:"plugins"`
}

// ManifestEntry 是列表里的一项；url 可以是绝对地址或相对列表文件的路径。
type ManifestEntry struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Version     string `json:"version"`
	Description string `json:"description,omitempty"`
	URL         string `json:"url"`
}

// parseManifest 把一段文本当插件列表解析；不是列表时返回 ok=false（不报错）。
//
// 导入接口允许用户直接贴 URL，下载回来的可能是单个插件也可能是列表，
// 这里只做「是不是 list」的判断，失败交给调用方按 JS 处理。
func ParseManifest(text string) (Manifest, bool) {
	trimmed := strings.TrimSpace(text)
	if !strings.HasPrefix(trimmed, "{") {
		return Manifest{}, false
	}
	var manifest Manifest
	if err := json.Unmarshal([]byte(trimmed), &manifest); err != nil {
		return Manifest{}, false
	}
	if len(manifest.Plugins) == 0 {
		return Manifest{}, false
	}
	return manifest, true
}

// stringifyJSON 用 JS 的 JSON.stringify 把值转成文本。
//
// 不用 Go 侧 Export+Marshal：插件里的对象可能带 undefined、getter、Symbol，
// Export 出来的形状与协议语义不完全一致，走 JS 自己的序列化最稳。
func stringifyJSON(vm *goja.Runtime, value goja.Value) (string, error) {
	jsonObject := vm.Get("JSON")
	if jsonObject == nil {
		return "", fmt.Errorf("运行时缺少 JSON")
	}
	stringify, ok := goja.AssertFunction(jsonObject.ToObject(vm).Get("stringify"))
	if !ok {
		return "", fmt.Errorf("运行时缺少 JSON.stringify")
	}
	out, err := stringify(jsonObject, value)
	if err != nil {
		return "", err
	}
	if goja.IsUndefined(out) || goja.IsNull(out) {
		return "", fmt.Errorf("值不可序列化")
	}
	return out.String(), nil
}

// jsErrorText 取出 JS 错误的可读文本（带栈时优先栈）。
func jsErrorText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
