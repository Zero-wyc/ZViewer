package hghub

// HPP 内容模型的 Go 映射（只取 ZViewer 用得上的字段）。
//
// 完整规范见 HGhub docs/plugin-protocol/05-content-model.md。这里刻意不做全字段
// 还原：ZViewer 的界面只消费「卡片 + 详情 + 选集 + 播放」四类数据，多余字段
// （stats、people、interaction、trailers…）留着只会让前后端各维护一份死代码。
// 未知字段一律忽略，符合协议「宿主必须忽略不认识的字段」的要求。

// 错误码。取值对齐 HPP 02 §8；HTTP 层据此映射状态码。
const (
	CodeInvalidArgument = "INVALID_ARGUMENT"
	CodeNotFound        = "NOT_FOUND"
	CodeUnsupported     = "UNSUPPORTED"
	CodeNetwork         = "NETWORK"
	CodeTimeout         = "TIMEOUT"
	CodeRateLimited     = "RATE_LIMITED"
	CodeCancelled       = "CANCELLED"
	CodeUpstreamError   = "UPSTREAM_ERROR"
	CodeUpstreamChanged = "UPSTREAM_CHANGED"
	CodeAuthRequired    = "AUTH_REQUIRED"
	CodeAuthExpired     = "AUTH_EXPIRED"
	CodeContentLocked   = "CONTENT_LOCKED"
	CodeInternal        = "INTERNAL"
)

// Error 是一次插件调用失败。Code 是前端做分支判断的唯一依据（错误文案可能会变）。
type Error struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if e.Message == "" {
		return e.Code
	}
	return e.Message
}

// newError 构造插件调用错误。
func newError(code, message string) *Error {
	return &Error{Code: code, Message: message}
}

// SearchResult 是搜索结果行，也是列表卡片的数据形状。
type SearchResult struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Cover       string `json:"cover,omitempty"`
	Description string `json:"description,omitempty"`
	Type        string `json:"type,omitempty"`
	Year        int    `json:"year,omitempty"`
	// Plugin / PluginName 由 Go 侧回填：HPP 的条目 id 只在插件内唯一，
	// 落到 ZViewer 的影片记录里必须带上插件身份，否则无法重解析。
	Plugin     string `json:"plugin,omitempty"`
	PluginName string `json:"pluginName,omitempty"`
}

// MediaDetail 是详情页数据。
type MediaDetail struct {
	ID          string     `json:"id"`
	Title       string     `json:"title"`
	Type        string     `json:"type,omitempty"`
	Cover       string     `json:"cover,omitempty"`
	Backdrop    string     `json:"backdrop,omitempty"`
	Description string     `json:"description,omitempty"`
	Year        int        `json:"year,omitempty"`
	Playlists   []Playlist `json:"playlists"`
	Plugin      string     `json:"plugin,omitempty"`
	PluginName  string     `json:"pluginName,omitempty"`
}

// Playlist 是同一部作品的一套分集列表（不同片源 / 配音 / 花絮）。
type Playlist struct {
	ID       string    `json:"id"`
	Label    string    `json:"label,omitempty"`
	Kind     string    `json:"kind,omitempty"`
	Episodes []Episode `json:"episodes"`
	// Next 非空表示分集没一次给完，需要调 media.listEpisodes 继续取。
	Next string `json:"next,omitempty"`
}

// Episode 是一集。
type Episode struct {
	ID            string   `json:"id"`
	Index         int      `json:"index"`
	Label         string   `json:"label,omitempty"`
	Title         string   `json:"title,omitempty"`
	Season        *int     `json:"season,omitempty"`
	EpisodeNumber *float64 `json:"episodeNumber,omitempty"`
	DurationSec   int      `json:"durationSec,omitempty"`
	Locked        bool     `json:"locked,omitempty"`
	LockReason    string   `json:"lockReason,omitempty"`
}

// PlaybackInfo 是一次解析结果。
type PlaybackInfo struct {
	Streams     []Stream        `json:"streams"`
	Servers     []Server        `json:"servers,omitempty"`
	Subtitles   []SubtitleTrack `json:"subtitles,omitempty"`
	ExpiresAt   int64           `json:"expiresAt,omitempty"`
	DurationSec int             `json:"durationSec,omitempty"`
	ResumeSec   int             `json:"resumeSec,omitempty"`
}

// Server 是可切换的播放线路。
type Server struct {
	ID    string `json:"id"`
	Label string `json:"label,omitempty"`
}

// SubtitleTrack 是字幕轨（SRT 由前端转 VTT）。
type SubtitleTrack struct {
	URL      string            `json:"url"`
	Format   string            `json:"format"`
	Language string            `json:"language,omitempty"`
	Label    string            `json:"label,omitempty"`
	Default  bool              `json:"default,omitempty"`
	Headers  map[string]string `json:"headers,omitempty"`
}

// 流的三种形态（HPP 05 §7.3）。
const (
	StreamKindMedia    = "media"
	StreamKindPage     = "page"
	StreamKindExternal = "external"
)

// Stream 是一条播放地址。
type Stream struct {
	URL        string            `json:"url"`
	Kind       string            `json:"kind,omitempty"`
	Format     string            `json:"format,omitempty"`
	Codec      string            `json:"codec,omitempty"`
	Label      string            `json:"label,omitempty"`
	Height     int               `json:"height,omitempty"`
	Bitrate    int64             `json:"bitrate,omitempty"`
	ServerID   string            `json:"serverId,omitempty"`
	Live       bool              `json:"live,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	ResolverID string            `json:"resolverId,omitempty"`
	External   *ExternalTarget   `json:"external,omitempty"`
}

// ExternalTarget 是没法在应用内播放时交给系统的提示信息。
type ExternalTarget struct {
	App  string `json:"app,omitempty"`
	Mime string `json:"mime,omitempty"`
}

// 插件形态（HPP meta.kind）。
const (
	KindSource   = "source"
	KindResolver = "resolver"
)
