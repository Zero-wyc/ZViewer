package anisubs

import (
	"strings"

	"zviewer/backend/internal/netutil"
)

// keywordPlaceholder 是订阅 source 的搜索地址模板里的关键词占位符
const keywordPlaceholder = "{keyword}"

// buildProviderSearchURL 把搜索地址模板展开成实际请求的 URL
//
// 模板里除了 {keyword} 还可能有中文、引号、花括号等非 URL 字面量
// （如 AnimeGarden 的 filter=[{"type":"动画","search":["{keyword}"]}]）。
// 只替换占位符不编码其余字符会让 Go 发出含引号与中文的非法请求行，上游直接 400，
// 所以替换后再把 URL 里不安全的字节统一做百分号编码，已编码的 %XX 保持原样。
func buildProviderSearchURL(template, keyword string) string {
	expanded := strings.ReplaceAll(template, keywordPlaceholder, netutil.EncodeURIComponent(strings.TrimSpace(keyword)))
	return escapeURLUnsafe(expanded)
}

// isURLQueryLiteral 判断字节能否安全地原样留在 URL 里（RFC 3986 的 unreserved 与 query 允许的保留字符）
func isURLQueryLiteral(c byte) bool {
	if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' {
		return true
	}
	return strings.IndexByte("-._~:/?@!$&'()*+,;=", c) >= 0
}

func isHexDigit(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

// escapeURLUnsafe 对 URL 中不安全的字节做百分号编码，保留合法字符与已有的 %XX 转义
func escapeURLUnsafe(raw string) string {
	const hex = "0123456789ABCDEF"
	var builder strings.Builder
	builder.Grow(len(raw) + 16)
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if isURLQueryLiteral(c) {
			builder.WriteByte(c)
			continue
		}
		if c == '%' && i+2 < len(raw) && isHexDigit(raw[i+1]) && isHexDigit(raw[i+2]) {
			builder.WriteByte(c)
			continue
		}
		builder.WriteByte('%')
		builder.WriteByte(hex[c>>4])
		builder.WriteByte(hex[c&0x0F])
	}
	return builder.String()
}
