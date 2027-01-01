package anisubs

import (
	"context"
	"fmt"
	"net/url"
	"time"

	"zviewer/backend/internal/webfetch"
)

// 上游 HTML 与订阅抓取
//
// Go 的 TLS 栈本身有独立指纹，不需要旧实现里借 PowerShell 换 .NET 指纹的回退

// defaultUserAgent 与旧版 scraper 的 UA 一致，改动会改变上游风控判断
const defaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

// browserAccept 是浏览器级 Accept 头，一并带上 RSS 的 accept
//
// ani-subs 的订阅 URL 常常就是 feed 地址，而有的站点只检查像不像浏览器
const browserAccept = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,application/rss+xml,application/atom+xml,*/*;q=0.8"

// browserAcceptLanguage 是浏览器级 Accept-Language
const browserAcceptLanguage = "zh-CN,zh;q=0.9,en;q=0.8,ja;q=0.7"

// fetchTimeout 是单次页面抓取的上限
const fetchTimeout = 20 * time.Second

// subscriptionTimeout 是订阅拉取的上限
const subscriptionTimeout = 30 * time.Second

// BuildBrowserHeaders 构造浏览器级请求头
//
// 不能加 Accept-Encoding：服务端会因此回 brotli，而 net/http 只在请求头由它自己添加时
// 才自动解 gzip，拿到的会是二进制。webfetch 也默认剥掉这个头
func BuildBrowserHeaders(rawURL string, extra map[string]string) map[string]string {
	headers := map[string]string{
		"User-Agent":                defaultUserAgent,
		"Accept":                    browserAccept,
		"Accept-Language":           browserAcceptLanguage,
		"Cache-Control":             "no-cache",
		"Pragma":                    "no-cache",
		"Sec-Ch-Ua":                 `"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"`,
		"Sec-Ch-Ua-Mobile":          "?0",
		"Sec-Ch-Ua-Platform":        `"Windows"`,
		"Sec-Fetch-Dest":            "document",
		"Sec-Fetch-Mode":            "navigate",
		"Sec-Fetch-Site":            "none",
		"Sec-Fetch-User":            "?1",
		"Upgrade-Insecure-Requests": "1",
	}

	if parsed, err := url.Parse(rawURL); err == nil && parsed.Scheme != "" && parsed.Host != "" {
		origin := parsed.Scheme + "://" + parsed.Host
		headers["Origin"] = origin
		headers["Referer"] = origin + "/"
	}
	for key, value := range extra {
		headers[key] = value
	}
	return headers
}

// IsCloudflareBlocked 判断响应是否被 Cloudflare 挑战页拦下
func IsCloudflareBlocked(result *webfetch.Result) bool {
	return webfetch.IsCloudflareBlocked(result.Status, result.Headers)
}

// cloudflareError 是统一的拦截文案，前端会原样展示给用户
func cloudflareError(status int) error {
	return fmt.Errorf("该数据源被 Cloudflare 防护拦截 [%d]，服务器无法直接访问", status)
}

// requestErrorSuffix 拼在错误信息尾部，形如 ` (detail)`
func requestErrorSuffix(result *webfetch.Result) string {
	if result.Error == "" {
		return ""
	}
	return " (" + result.Error + ")"
}

// fetchHTML 抓取页面 HTML，使用默认浏览器 UA
func fetchHTML(ctx context.Context, rawURL string, cookies string) (string, error) {
	return fetchHTMLWithUserAgent(ctx, rawURL, cookies, "")
}

// fetchHTMLWithUserAgent 抓取页面 HTML，userAgent 非空时覆盖默认 UA（源配置 searchConfig.userAgent）
func fetchHTMLWithUserAgent(ctx context.Context, rawURL, cookies, userAgent string) (string, error) {
	extra := make(map[string]string, 2)
	if cookies != "" {
		extra["Cookie"] = cookies
	}
	if userAgent != "" {
		extra["User-Agent"] = userAgent
	}
	result := webfetch.Fetch(ctx, rawURL, webfetch.Options{
		Headers: BuildBrowserHeaders(rawURL, extra),
		Timeout: fetchTimeout,
	})
	if IsCloudflareBlocked(result) {
		return "", cloudflareError(result.Status)
	}
	if !result.OK {
		return "", fmt.Errorf("请求失败 [%d]: %s%s", result.Status, rawURL, requestErrorSuffix(result))
	}
	return result.Body, nil
}

// FetchSubscription 拉取 ani-subs 订阅 JSON
//
// 走 GitHub CDN 前缀，订阅多半托管在 raw.githubusercontent.com；失败时若命中内置默认订阅
// 则回退本地副本，那两个订阅在 Cloudflare 后面，内嵌副本是最后的可用性保障
func FetchSubscription(ctx context.Context, rawURL string) (*Subscription, error) {
	proxied := proxyGitHubURL(rawURL)
	result := webfetch.Fetch(ctx, proxied, webfetch.Options{
		Headers: map[string]string{
			"User-Agent": defaultUserAgent,
			"Accept":     "application/json",
		},
		Timeout: subscriptionTimeout,
	})

	var fetchErr error
	if !result.OK {
		fetchErr = fmt.Errorf("获取 ani-subs 订阅失败 [%d]: %s%s", result.Status, proxied, requestErrorSuffix(result))
	}

	if fetchErr == nil {
		subscription, err := decodeSubscription(result.Body)
		if err == nil {
			return subscription, nil
		}
		fetchErr = err
	}

	if fallback := localFallback(rawURL); fallback != nil {
		return fallback, nil
	}
	return nil, fetchErr
}

// proxyGitHubURL 拼前缀式代理地址
//
// 实现在 webfetch 里：Kazumi 的规则拉取要走同一条改写，各写一份迟早会分叉
func proxyGitHubURL(raw string) string {
	return webfetch.ProxyGitHubURL(raw)
}
