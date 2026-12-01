package cms

import (
	"context"
	"html"
	"log"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// 采集站「分享页」二次解析
//
// 苹果 CMS V10 会把同一部剧拆成多条线路，带 _m3u8 后缀的线路给真 m3u8，
// 第 0 条线路（feifan / dytt / liangzi 之类）给的是分享页
// https://vod.example.com/share/<hash>
//
// 分享页本身是 text/html，真链写在内联脚本里，各站变量名还不统一：
//
//	const url = "/20230329/10135_3e7ea150/index.m3u8?sign=b761e5df..."
//	var main = "/20220404/794_e47294f5/index.m3u8?sign=68f4afb9..."
//
// 把分享页当媒体地址交给播放器，浏览器下载到的是 HTML，表现为能加载但黑屏、
// 时长为 0；这里抓下分享页，从脚本里捞真实地址

const (
	// pageResolveTimeout 是抓分享页的等待上限，分享页通常 1-3KB
	pageResolveTimeout = 8 * time.Second
	// pageResolveMaxBody 限制页面大小，整个 m3u8 也就几十 KB，
	// 1MiB 足够挡住「站点把视频 base64 塞进 HTML」的极端页
	pageResolveMaxBody = 1 << 20
)

var (
	// absMediaPattern 匹配引号包裹的绝对媒体地址，匹配前已反转义 JSON 的 \/
	absMediaPattern = regexp.MustCompile(
		`(?i)["'](https?://[^"'\s<>]+?\.(?:m3u8|mp4|flv|mkv)(?:\?[^"'\s<>]*)?)["']`)
	// relMediaPattern 匹配引号包裹的站内相对地址
	relMediaPattern = regexp.MustCompile(
		`(?i)["'](/[^"'\s<>]+?\.(?:m3u8|mp4|flv|mkv)(?:\?[^"'\s<>]*)?)["']`)
)

// resolvePlayablePage 判断 link 是否已经是媒体地址；不是就抓页面提取真实地址
//
// 返回 ok=false 表示「不是媒体地址，也没能从页面里找到」，调用方保持原样，
// 不要把没找到升级成解析失败
func resolvePlayablePage(
	ctx context.Context, link string, headers map[string]string,
) (string, MediaFormat, bool) {
	if format := DetectMediaFormat(link); format != FormatUnknown {
		return link, format, true
	}

	result := fetchText(ctx, link, headers, pageResolveTimeout)
	if result.Status < 200 || result.Status >= 300 || result.Body == "" {
		log.Printf("[cms] 分享页解析跳过 status=%d len=%d err=%s url=%s",
			result.Status, len(result.Body), result.Error, link)
		return "", FormatUnknown, false
	}
	body := result.Body
	if len(body) > pageResolveMaxBody {
		body = body[:pageResolveMaxBody]
	}
	// JSON 内联脚本把斜杠转义成 \/，HTML 把 & 转义成 &amp;；
	// 两种都要还原，否则匹配不到或签名参数被截断
	body = strings.ReplaceAll(body, `\/`, "/")
	body = html.UnescapeString(body)

	if match := absMediaPattern.FindStringSubmatch(body); len(match) > 1 {
		return match[1], DetectMediaFormat(match[1]), true
	}
	if match := relMediaPattern.FindStringSubmatch(body); len(match) > 1 {
		base, err := url.Parse(link)
		if err != nil {
			return "", FormatUnknown, false
		}
		ref, err := url.Parse(match[1])
		if err != nil {
			return "", FormatUnknown, false
		}
		absolute := base.ResolveReference(ref).String()
		return absolute, DetectMediaFormat(absolute), true
	}
	return "", FormatUnknown, false
}
