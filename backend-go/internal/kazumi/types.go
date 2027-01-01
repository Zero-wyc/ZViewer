package kazumi

import (
	"context"

	"zviewer/backend/internal/anisubs"
)

// Kazumi 规则源的数据结构
//
// 规则来自社区仓库 Predidit/KazumiRules，字段写法很松，类型标错、该有的没有都存在；
// 所以模式字段 searchMode / chapterMode 用 any 承载，由 normalizeRuleMode 判成 xpath 或 api

// MediaFormat 是媒体容器格式，取值 mp4 / hls / flv / unknown
//
// 复用 anisubs 的定义：两侧的 detectMediaFormat 逐字相同，另立一套枚举只会在 DTO 处来回转换
type MediaFormat = anisubs.MediaFormat

// SearchResult 是一条搜索结果
//
// Cover 用指针：取不到封面时整键消失，string 加 omitempty 分不出键不存在与空串
// description 在 Kazumi 里从不赋值，不声明
type SearchResult struct {
	ID     string  `json:"id"`
	Title  string  `json:"title"`
	Cover  *string `json:"cover,omitempty"`
	Source string  `json:"source"`
}

// Episode 是一集
//
// EpisodeNumber 用 float64：规则允许 `第 1.5 话`，id 里拼的是这个值的字符串形式，
// 取整会让 id 与前端记录对不上
type Episode struct {
	ID             string         `json:"id"`
	Title          string         `json:"title"`
	EpisodeNumber  float64        `json:"episodeNumber"`
	PlaybackParams map[string]any `json:"playbackParams"`
}

// PlaybackURL 是解析出来的播放地址
type PlaybackURL struct {
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers,omitempty"`
	Format  string            `json:"format,omitempty"`
}

// Provider 是一个 Kazumi 数据源
type Provider interface {
	Name() string
	Search(ctx context.Context, keyword string) ([]SearchResult, error)
	Episodes(ctx context.Context, identifier string) ([]Episode, error)
	PlaybackURL(ctx context.Context, episode Episode) (*PlaybackURL, error)
}

// Rule 是 Kazumi 规则 JSON
//
// 只声明实际用到的字段；规则里 adBlocker / useWebview 这类开关给客户端 App 用，
// 后端不参与。AntiCrawlerConfig 只用来识别验证页并给出明确报错，不做 WebView 交互
type Rule struct {
	API     string `json:"api"`
	Type    string `json:"type"`
	Name    string `json:"name"`
	Version string `json:"version"`
	// Deprecated 是上游标记：规则对应的站点已不可用或已被替代，不再参与加载
	Deprecated      bool   `json:"deprecated"`
	MuliSources     bool   `json:"muliSources"`
	UseWebview      bool   `json:"useWebview"`
	UseNativePlayer bool   `json:"useNativePlayer"`
	UsePost         bool   `json:"usePost"`
	UseLegacyParser bool   `json:"useLegacyParser"`
	AdBlocker       bool   `json:"adBlocker"`
	UserAgent       string `json:"userAgent"`
	Referer         string `json:"referer"`
	BaseURL         string `json:"baseURL"`
	SearchURL       string `json:"searchURL"`
	SearchList      string `json:"searchList"`
	SearchName      string `json:"searchName"`
	SearchResult    string `json:"searchResult"`
	ChapterRoads    string `json:"chapterRoads"`
	ChapterResult   string `json:"chapterResult"`
	// SearchMode / ChapterMode 取 xpath 或 api，缺省按 xpath
	SearchMode       any               `json:"searchMode"`
	ChapterMode      any               `json:"chapterMode"`
	SearchAPIConfig  *APISearchConfig  `json:"searchApiConfig"`
	ChapterAPIConfig *APIChapterConfig `json:"chapterApiConfig"`
	// AntiCrawlerConfig 对齐上游 antiCrawlerConfig，仅在 enabled 时用于识别验证页
	AntiCrawlerConfig *AntiCrawlerConfig `json:"antiCrawlerConfig"`
}

// AntiCrawlerConfig 对齐上游 AntiCrawlerConfig
//
// CaptchaDetectType：1 xpath、2 文本包含、3 正则（忽略大小写、单行点匹配）。检测值为空时
// 回落到验证码图片/按钮选择器，与上游一致
type AntiCrawlerConfig struct {
	Enabled            bool   `json:"enabled"`
	CaptchaType        int    `json:"captchaType"`
	CaptchaImage       string `json:"captchaImage"`
	CaptchaInput       string `json:"captchaInput"`
	CaptchaButton      string `json:"captchaButton"`
	CaptchaDetectType  int    `json:"captchaDetectType"`
	CaptchaDetectValue string `json:"captchaDetectValue"`
	CaptchaScript      string `json:"captchaScript"`
}

// APISearchConfig 对齐上游 ApiSearchConfig，即 apiLevel 9 的 JSON 搜索
type APISearchConfig struct {
	Request    *APIRequest `json:"request"`
	ListPath   any         `json:"listPath"`
	NamePath   any         `json:"namePath"`
	SourcePath any         `json:"sourcePath"`
	// SourceTemplate 是详情页模板，@source 替换为 URL 编码后的来源值；空则原样保留
	SourceTemplate any `json:"sourceTemplate"`
}

// APIEpisodePageConfig 是播放页地址模板
type APIEpisodePageConfig struct {
	URL   any            `json:"url"`
	Query map[string]any `json:"query"`
}

// APIChapterConfig 对齐上游 ApiChapterConfig
type APIChapterConfig struct {
	Request *APIRequest `json:"request"`
	// Format 取 nested（JSONPath 结构化）或 delimited（苹果 CMS 分隔串）
	Format           any `json:"format"`
	RoadsPath        any `json:"roadsPath"`
	RoadNamePath     any `json:"roadNamePath"`
	EpisodesPath     any `json:"episodesPath"`
	EpisodeNamePath  any `json:"episodeNamePath"`
	EpisodeURLPath   any `json:"episodeUrlPath"`
	RoadNamesPath    any `json:"roadNamesPath"`
	RoadEpisodesPath any `json:"roadEpisodesPath"`
	RoadSeparator    any `json:"roadSeparator"`
	EpisodeSeparator any `json:"episodeSeparator"`
	FieldSeparator   any `json:"fieldSeparator"`
	// Variables 是命名捕获：变量名到章节响应上的 JSONPath
	Variables   map[string]any        `json:"variables"`
	EpisodePage *APIEpisodePageConfig `json:"episodePage"`
}

// APIRequest 是 API 规则请求模板
type APIRequest struct {
	Method  any            `json:"method"`
	URL     any            `json:"url"`
	Headers map[string]any `json:"headers"`
	Query   map[string]any `json:"query"`
	// BodyType 取 none / json / form，默认 none，仅 POST 生效
	BodyType any `json:"bodyType"`
	Body     any `json:"body"`
}

// Road 是一条播放线路（选集结果）
type Road struct {
	Name   string
	URLs   []string
	Titles []string
}

// SearchItem 是一条 API 搜索结果，Src 可能还是裸 id，由 provider 归一化
type SearchItem struct {
	Name string
	Src  string
}
