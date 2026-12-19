package proxy

import "strings"

// MediaFormat 是容器格式的归一化枚举
type MediaFormat string

const (
	FormatMP4     MediaFormat = "mp4"
	FormatWebm    MediaFormat = "webm"
	FormatMKV     MediaFormat = "mkv"
	FormatAVI     MediaFormat = "avi"
	FormatFLV     MediaFormat = "flv"
	FormatWMV     MediaFormat = "wmv"
	FormatMOV     MediaFormat = "mov"
	FormatTS      MediaFormat = "ts"
	FormatHLS     MediaFormat = "hls"
	FormatUnknown MediaFormat = "unknown"
)

var formatByExt = map[string]MediaFormat{
	"mp4":  FormatMP4,
	"m4v":  FormatMP4,
	"webm": FormatWebm,
	"mkv":  FormatMKV,
	"avi":  FormatAVI,
	"flv":  FormatFLV,
	"wmv":  FormatWMV,
	"mov":  FormatMOV,
	"m2ts": FormatTS,
	"ts":   FormatTS,
	"m3u8": FormatHLS,
}

var contentTypeByFormat = map[MediaFormat]string{
	FormatMP4:     "video/mp4",
	FormatWebm:    "video/webm",
	FormatMKV:     "video/x-matroska",
	FormatAVI:     "video/x-msvideo",
	FormatFLV:     "video/x-flv",
	FormatWMV:     "video/x-ms-wmv",
	FormatMOV:     "video/quicktime",
	FormatTS:      "video/mp2t",
	FormatHLS:     "application/vnd.apple.mpegurl",
	FormatUnknown: "application/octet-stream",
}

// DetectMediaFormat 按扩展名判断容器格式
//
// 只认最后一个点之后的部分，且点不能在末尾，避免把 a.mkv.tmp 当成可播放媒体
func DetectMediaFormat(filename string) MediaFormat {
	if filename == "" {
		return FormatUnknown
	}
	// 先剥离 query/hash，签名直链的扩展名后面常跟 ?sign=...
	if cut := strings.IndexAny(filename, "?#"); cut >= 0 {
		filename = filename[:cut]
	}
	idx := strings.LastIndex(filename, ".")
	if idx < 0 || idx == len(filename)-1 {
		return FormatUnknown
	}
	if f, ok := formatByExt[strings.ToLower(filename[idx+1:])]; ok {
		return f
	}
	return FormatUnknown
}

// ContentTypeForFormat 返回该容器对应的 MIME
//
// 上游网盘常把 Content-Type 报成 application/octet-stream，播放器据此会选错解码器
func ContentTypeForFormat(f MediaFormat) string {
	if ct, ok := contentTypeByFormat[f]; ok {
		return ct
	}
	return "application/octet-stream"
}
