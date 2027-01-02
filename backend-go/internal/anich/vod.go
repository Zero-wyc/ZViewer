package anich

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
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

// VodLineID 返回线路的稳定短 ID（URL 的 SHA-256 前缀），供前端按 ID 选择线路：
// 上游线路顺序变化时也不会选中别的线路
func VodLineID(rawURL string) string {
	sum := sha256.Sum256([]byte(rawURL))
	return hex.EncodeToString(sum[:])[:10]
}

// UniqueVodLines 按 URL 去重，保留首次出现（即排序更靠前）的那条
func UniqueVodLines(lines []VodLine) []VodLine {
	seen := make(map[string]struct{}, len(lines))
	out := make([]VodLine, 0, len(lines))
	for _, line := range lines {
		if _, ok := seen[line.URL]; ok {
			continue
		}
		seen[line.URL] = struct{}{}
		out = append(out, line)
	}
	return out
}

// VodLineInfo 是暴露给前端做线路选择的线路描述
type VodLineInfo struct {
	// ID 是线路稳定标识，解析时通过 lineId 回传
	ID string `json:"id"`
	// Index 是在排序去重列表里的序号（从 1 开始）
	Index   int    `json:"index"`
	Label   string `json:"label"`
	Caption string `json:"caption,omitempty"`
	From    string `json:"from,omitempty"`
	Title   string `json:"title,omitempty"`
	Quality int    `json:"quality"`
	Format  string `json:"format,omitempty"`
	Advance bool   `json:"advance,omitempty"`
}

// BuildVodLineInfos 把排序后的线路转成前端下拉选项描述
func BuildVodLineInfos(lines []VodLine) []VodLineInfo {
	infos := make([]VodLineInfo, 0, len(lines))
	for index, line := range lines {
		format := ""
		if line.Format != "" && line.Format != anisubs.FormatUnknown {
			format = string(line.Format)
		}
		infos = append(infos, VodLineInfo{
			ID:      VodLineID(line.URL),
			Index:   index + 1,
			Label:   LineLabel(line),
			Caption: line.Caption,
			From:    line.From,
			Title:   line.Title,
			Quality: line.Quality,
			Format:  format,
			Advance: line.Advance,
		})
	}
	return infos
}

// LineLabel 生成线路下拉使用的简短标签：清理后的 caption + 来源代码 + 容器格式
func LineLabel(line VodLine) string {
	parts := []string{compactVodCaption(line.Caption, line.Quality)}
	if from := strings.TrimSpace(line.From); from != "" {
		parts = append(parts, from)
	}
	if line.Format != "" && line.Format != anisubs.FormatUnknown {
		parts = append(parts, strings.ToUpper(string(line.Format)))
	}
	return strings.Join(parts, " · ")
}

// compactVodCaption 按「·」拆开 caption 并去掉重复片段，例如「1080P · 1080P」→「1080P」、
// 「全集(全高清-1080P) · 1080P」→「全集(全高清-1080P)」；caption 为空时回退清晰度档位
func compactVodCaption(caption string, quality int) string {
	segments := strings.FieldsFunc(caption, func(r rune) bool { return r == '·' })
	kept := make([]string, 0, len(segments))
	for _, segment := range segments {
		segment = strings.TrimSpace(segment)
		if segment == "" {
			continue
		}
		duplicate := false
		for _, prev := range kept {
			if strings.Contains(strings.ToLower(prev), strings.ToLower(segment)) {
				duplicate = true
				break
			}
		}
		if !duplicate {
			kept = append(kept, segment)
		}
	}
	if len(kept) == 0 {
		switch quality {
		case 3:
			return "1080P"
		case 2:
			return "720P"
		default:
			return "标清"
		}
	}
	return strings.Join(kept, " · ")
}
