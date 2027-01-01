package anisubs

import "context"

// ani-subs 订阅 schema，即 ani-subs JSON 的子集
//
// 只声明真正用到的字段，订阅文件由社区维护，字段只增不减

// MediaFormat 是媒体容器格式
type MediaFormat string

const (
	FormatMP4     MediaFormat = "mp4"
	FormatHLS     MediaFormat = "hls"
	FormatFLV     MediaFormat = "flv"
	FormatUnknown MediaFormat = "unknown"
)

// SearchResult 是一条搜索结果
type SearchResult struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	// Cover 为 nil 表示源没给封面，整个键消失
	Cover       *string `json:"cover,omitempty"`
	Description *string `json:"description,omitempty"`
	Source      string  `json:"source"`
}

// Episode 是一集
//
// EpisodeNumber 用 float64：规则允许 `第 1.5 话` 这种集号，取整会改变 id 与展示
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

// Provider 是一个 ani-subs 数据源
//
// 旧版没有 context，靠全局 AbortController 取消；Go 侧一路带下来
// 上游抓取能立刻收尾
type Provider interface {
	Name() string
	Search(ctx context.Context, keyword string) ([]SearchResult, error)
	Episodes(ctx context.Context, identifier string) ([]Episode, error)
	PlaybackURL(ctx context.Context, episode Episode) (*PlaybackURL, error)
}

// Subscription 是订阅 JSON 的根结构
type Subscription struct {
	// SingleSource 标记裸的单个源 JSON：官方仓库里每个源另有一份 subs/web|api|bt/<name>.json，
	// 不是订阅外壳。解码时包成单源订阅，构建 provider 时据此加地址后缀，避免多个单源撞 id
	SingleSource bool `json:"-"`
	// SchemaVersion 是订阅格式版本，2 起媒体源直接放在顶层 mediaSources
	SchemaVersion int `json:"schemaVersion"`
	// MediaSources 是 schemaVersion 2 及以上的媒体源列表
	MediaSources []MediaSource `json:"mediaSources"`
	// ExportedMediaSourceDataList 是 schemaVersion 1 的包装结构
	ExportedMediaSourceDataList *struct {
		MediaSources []MediaSource `json:"mediaSources"`
	} `json:"exportedMediaSourceDataList"`
}

// Sources 返回订阅里的媒体源列表
//
// 上游订阅已升到 schemaVersion 2，mediaSources 提到顶层；只认旧字段会让服务端停在
// 编译时的内置快照上，上游修好的规则一条也进不来
func (s *Subscription) Sources() []MediaSource {
	if s == nil {
		return nil
	}
	if len(s.MediaSources) > 0 {
		return s.MediaSources
	}
	if s.ExportedMediaSourceDataList != nil {
		return s.ExportedMediaSourceDataList.MediaSources
	}
	return nil
}

// MediaSource 是订阅里的单个媒体源
type MediaSource struct {
	// ID 是上游给的稳定 slug（如 2k-dongman），订阅增删重排不会变；老订阅可能没有
	ID        string   `json:"id"`
	Tags      []string `json:"tags"`
	FactoryID string   `json:"factoryId"`
	Version   int      `json:"version"`
	Arguments struct {
		Name         string        `json:"name"`
		Description  string        `json:"description"`
		IconURL      string        `json:"iconUrl"`
		Tier         int           `json:"tier"`
		SearchConfig *SearchConfig `json:"searchConfig"`
		// ChannelTiers 是线路级覆盖配置，目前只解析不断言使用
		ChannelTiers any `json:"channelTiers"`
	} `json:"arguments"`
}

// SearchConfig 是 web-selector 抓取配置，ani-subs JSON schema 的子集
//
// 指针字段区分没配与配了空串，两者走不同分支：matchVideo.referer 为空串时不下发
// Referer，缺省时才回落页面地址
type SearchConfig struct {
	SearchURL                  string `json:"searchUrl"`
	RawBaseURL                 string `json:"rawBaseUrl"`
	SearchUseOnlyFirstWord     bool   `json:"searchUseOnlyFirstWord"`
	SearchRemoveSpecial        bool   `json:"searchRemoveSpecial"`
	SearchUseSubjectNamesCount int    `json:"searchUseSubjectNamesCount"`
	SubjectFormatID            string `json:"subjectFormatId"`

	SelectorSubjectFormatA               *SubjectFormatA               `json:"selectorSubjectFormatA"`
	SelectorSubjectFormatIndexed         *SubjectFormatIndexed         `json:"selectorSubjectFormatIndexed"`
	SelectorSubjectFormatJSONPathIndexed *SubjectFormatJSONPathIndexed `json:"selectorSubjectFormatJsonPathIndexed"`

	ChannelFormatID                string                  `json:"channelFormatId"`
	SelectorChannelFormatFlattened *ChannelFormatFlattened `json:"selectorChannelFormatFlattened"`
	SelectorChannelFormatNoChannel *ChannelFormatNoChannel `json:"selectorChannelFormatNoChannel"`

	DefaultResolution       string `json:"defaultResolution"`
	DefaultSubtitleLanguage string `json:"defaultSubtitleLanguage"`
	FilterByEpisodeSort     bool   `json:"filterByEpisodeSort"`
	FilterBySubjectName     bool   `json:"filterBySubjectName"`

	SelectMedia *struct {
		DistinguishSubjectName bool `json:"distinguishSubjectName"`
		DistinguishChannelName bool `json:"distinguishChannelName"`
	} `json:"selectMedia"`

	MatchVideo *MatchVideo `json:"matchVideo"`

	// UserAgent 是源站要求的请求 UA，为空时用浏览器默认值
	UserAgent string `json:"userAgent"`
	// RequestInterval 是 json-api 请求间隔（毫秒）；SearchCacheTTL 只影响客户端缓存，后端不实现
	RequestInterval int   `json:"requestInterval"`
	SearchCacheTTL  int64 `json:"searchCacheTtl"`
	// AutoMatch 是客户端自动匹配层配置，后端不做匹配，只保留字段便于展示/透传
	AutoMatch any `json:"autoMatch"`

	// 以下字段仅 json-api 工厂使用
	BaseURL        string               `json:"baseUrl"`
	Headers        string               `json:"headers"`
	JSONAPISearch  *JSONAPISearchStage  `json:"search"`
	JSONAPISubject *JSONAPISubjectStage `json:"subject"`
	JSONAPIPlay    *JSONAPIPlayStage    `json:"play"`
}

// SubjectFormatA 对应 `subjectFormatId: 'a'`，列表项本身就是链接
type SubjectFormatA struct {
	SelectLists       string `json:"selectLists"`
	PreferShorterName bool   `json:"preferShorterName"`
}

// SubjectFormatIndexed 对应 `subjectFormatId: 'indexed'`，名称与链接分列
type SubjectFormatIndexed struct {
	SelectNames       string `json:"selectNames"`
	SelectLinks       string `json:"selectLinks"`
	PreferShorterName bool   `json:"preferShorterName"`
}

// SubjectFormatJSONPathIndexed 对应 `subjectFormatId: 'json-path-indexed'`，接口返回 JSON
type SubjectFormatJSONPathIndexed struct {
	SelectNames  string `json:"selectNames"`
	SelectLinks  string `json:"selectLinks"`
	SelectCovers string `json:"selectCovers"`
	// LinkTemplate 把 JSON 里的裸 id 渲染成详情地址，形如 /voddetail/{value}.html
	// 官方 css1 的 2k动漫、路漫漫、Anime7、girigiri 都靠它拼详情页
	LinkTemplate      string `json:"linkTemplate"`
	PreferShorterName bool   `json:"preferShorterName"`
}

// ChannelFormatFlattened 对应 `channelFormatId: 'index-grouped'`，按线路分组
type ChannelFormatFlattened struct {
	SelectChannelNames         string `json:"selectChannelNames"`
	MatchChannelName           string `json:"matchChannelName"`
	SelectEpisodeLists         string `json:"selectEpisodeLists"`
	SelectEpisodesFromList     string `json:"selectEpisodesFromList"`
	SelectEpisodeLinksFromList string `json:"selectEpisodeLinksFromList"`
	MatchEpisodeSortFromName   string `json:"matchEpisodeSortFromName"`
}

// ChannelFormatNoChannel 对应 `channelFormatId: 'no-channel'`，不分线路
type ChannelFormatNoChannel struct {
	SelectEpisodes           string `json:"selectEpisodes"`
	SelectEpisodeLinks       string `json:"selectEpisodeLinks"`
	MatchEpisodeSortFromName string `json:"matchEpisodeSortFromName"`
}

// MatchVideo 是视频地址匹配规则
type MatchVideo struct {
	EnableNestedURL   bool   `json:"enableNestedUrl"`
	MatchNestedURL    string `json:"matchNestedUrl"`
	MatchVideoURL     string `json:"matchVideoUrl"`
	Cookies           string `json:"cookies"`
	AddHeadersToVideo *struct {
		// Referer 为 nil 表示规则没写这个键，回落页面地址；空串表示显式不带 Referer
		Referer   *string `json:"referer"`
		UserAgent string  `json:"userAgent"`
		Origin    string  `json:"origin"`
	} `json:"addHeadersToVideo"`
}

// subjectLink 是搜索结果页解析出来的主体链接
type subjectLink struct {
	Title string
	URL   string
	Cover *string
}

// episodeInfo 是详情页解析出来的一集
type episodeInfo struct {
	ID            string
	Title         string
	EpisodeNumber float64
	URL           string
}

// videoMatch 是剧集页解析出来的播放地址
type videoMatch struct {
	URL     string
	Headers map[string]string
	Format  MediaFormat
}

// strPtr 返回字符串指针
func strPtr(value string) *string { return &value }
