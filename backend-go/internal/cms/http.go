package cms

import (
	"context"
	"time"

	"zviewer/backend/internal/webfetch"
)

// 上游文本获取的薄适配层，实现在 internal/webfetch
//
// anisubs 的抓取逻辑与这里相同（同样的 charset 嗅探、HTTP 非 2xx 不返回 error），
// 所以抽出去共用

// DefaultUserAgent 与旧版 cmsProvider 的 UA 一致
const DefaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

// fetchResult 是 fetchText 的返回结构
type fetchResult struct {
	Status int
	Body   string
	OK     bool
	Error  string
}

// fetchText 获取 URL 文本内容，自动跟随重定向、按 charset 解码
//
// 失败不返回 error：调用方需要区分 HTTP 非 2xx 与网络失败，
// 并统一成「拉取配置失败 [0]: url (socket hang up)」这类文案
func fetchText(ctx context.Context, url string, headers map[string]string, timeout time.Duration) *fetchResult {
	result := webfetch.Fetch(ctx, url, webfetch.Options{
		Headers: headers,
		Timeout: timeout,
	})
	return &fetchResult{
		Status: result.Status,
		Body:   result.Body,
		OK:     result.OK,
		Error:  result.Error,
	}
}

// decodeBody 按字符集解码响应字节
func decodeBody(raw []byte, contentType string) string {
	return webfetch.DecodeBody(raw, contentType)
}
