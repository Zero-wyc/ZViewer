package anich

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strings"

	"zviewer/backend/internal/anisubs"
)

// VodLine 是解码、打分后的一条播放线路
type VodLine struct {
	URL     string
	Sort    uint32
	Type    string
	Caption string
	From    string
	Title   string
	// Quality 为清晰度档：1080P/蓝光/4K = 3，720P = 2，其余 = 1
	Quality int
	// Advance 标记「先行」「预告」等非正片线路
	Advance bool
	Format  anisubs.MediaFormat
}

// DecodeVodURL 还原 /vod 响应里被混淆的 URL
//
// 上游在标准 base64 串的第 4 个字符（下标 3）处插了一个垃圾字符；去掉后按
// base64url 解码，必要时回退标准 base64（URL 本身可能含 +/）。只接受 http/https。
func DecodeVodURL(obfuscated string) (string, error) {
	raw := strings.TrimSpace(obfuscated)
	if len(raw) < 4 {
		return "", errors.New("URL 混淆串过短")
	}
	fixed := strings.TrimRight(raw[:3]+raw[4:], "=")
	if fixed == "" {
		return "", errors.New("URL 混淆串为空")
	}
	decoded, err := base64.RawURLEncoding.DecodeString(fixed)
	if err != nil {
		decoded, err = base64.RawStdEncoding.DecodeString(fixed)
	}
	if err != nil {
		return "", fmt.Errorf("URL 解码失败: %w", err)
	}
	out := strings.TrimSpace(string(decoded))
	parsed, err := url.Parse(out)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", errors.New("解码结果不是有效的 HTTP URL")
	}
	return out, nil
}

// BuildVodLines 把上游线路转成可排序线路，跳过解码失败或非 http(s) 的条目
func BuildVodLines(items []VodItem) []VodLine {
	lines := make([]VodLine, 0, len(items))
	for _, item := range items {
		decoded, err := DecodeVodURL(item.URL)
		if err != nil {
			continue
		}
		text := item.Caption + " " + item.Title
		lines = append(lines, VodLine{
			URL:     decoded,
			Sort:    item.Sort,
			Type:    item.Type,
			Caption: item.Caption,
			From:    item.From,
			Title:   item.Title,
			Quality: qualityTier(text),
			Advance: isAdvanceLine(text),
			Format:  anisubs.DetectMediaFormat(decoded),
		})
	}
	return lines
}

// RankVodLines 按「清晰度 > 非先行 > MP4 优先于 HLS > 上游顺序」稳定排序
func RankVodLines(lines []VodLine) []VodLine {
	ranked := append([]VodLine(nil), lines...)
	sort.SliceStable(ranked, func(i, j int) bool {
		left, right := ranked[i], ranked[j]
		if left.Quality != right.Quality {
			return left.Quality > right.Quality
		}
		if left.Advance != right.Advance {
			return !left.Advance
		}
		leftFormat, rightFormat := formatRank(left.Format), formatRank(right.Format)
		if leftFormat != rightFormat {
			return leftFormat > rightFormat
		}
		return false
	})
	return ranked
}

func qualityTier(text string) int {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "4k"),
		strings.Contains(lower, "2160"),
		strings.Contains(lower, "1080"),
		strings.Contains(lower, "蓝光"),
		strings.Contains(lower, "bluray"),
		strings.Contains(lower, "blu-ray"),
		strings.Contains(lower, "bdrip"):
		return 3
	case strings.Contains(lower, "720"):
		return 2
	default:
		return 1
	}
}

func isAdvanceLine(text string) bool {
	return strings.Contains(text, "先行") || strings.Contains(text, "预告")
}

func formatRank(format anisubs.MediaFormat) int {
	switch format {
	case anisubs.FormatMP4:
		return 2
	case anisubs.FormatFLV, anisubs.FormatUnknown:
		return 1
	default:
		return 0
	}
}
