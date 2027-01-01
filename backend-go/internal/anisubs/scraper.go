package anisubs

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/PuerkitoBio/goquery"
	"github.com/dlclark/regexp2"
)

// HTML 抓取与选择器解析
//
// 订阅里的选择器由社区维护，等价于 CSS3 子集加 JS 正则：CSS 交给 goquery 的 cascadia，
// 正则交给 regexp2，因为 matchVideoUrl 大量用 `(?!...)` 负向先行断言而 RE2 不支持
//
// regexp2 是回溯引擎，必须设 MatchTimeout：规则来自外部，灾难性回溯不能把进程拖住

// regexTimeout 是单条规则的正则匹配上限
const regexTimeout = 5 * time.Second

// defaultEpisodePattern 是没配 matchEpisodeSortFromName 时的默认集号规则
var defaultEpisodePattern = regexp.MustCompile(`第\s*(\d+(?:\.\d+)?)\s*[话集]`)

// anyNumberPattern 是规则匹配失败后的默认规则，取第一段数字
var anyNumberPattern = regexp.MustCompile(`(\d+(?:\.\d+)?)`)

// urlSchemePattern 判断是否已是绝对地址
var urlSchemePattern = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*:`)

// unquotedAttrValue 匹配 `[attr=value]` / `[attr^=value]` 这类未加引号的属性值
var unquotedAttrValue = regexp.MustCompile(`\[([A-Za-z_][-\w:]*)([~^$*|]?=)([^"'\]][^\]]*)\]`)

// normalizeSelector 给未加引号的属性值补上引号
//
// 订阅里有 `.nav-tabs a[href^=#playlist]` 这种写法，浏览器端的 querySelectorAll 能处理，
// cascadia 却直接判为非法选择器并返回空集，规则对得上页面也一条都取不出来
func normalizeSelector(selector string) string {
	if !strings.Contains(selector, "[") {
		return selector
	}
	return unquotedAttrValue.ReplaceAllStringFunc(selector, func(match string) string {
		parts := unquotedAttrValue.FindStringSubmatch(match)
		if len(parts) < 4 {
			return match
		}
		value := strings.TrimSpace(parts[3])
		if value == "" {
			return match
		}
		return "[" + parts[1] + parts[2] + `"` + value + `"]`
	})
}

// finder 抽象 goquery 的 Document 与 Selection，两者都有 Find
type finder interface {
	Find(selector string) *goquery.Selection
}

// findAll 是 doc.Find 的宽松版本：选择器先过 normalizeSelector
func findAll(node finder, selector string) *goquery.Selection {
	if strings.TrimSpace(selector) == "" {
		return &goquery.Selection{}
	}
	return node.Find(normalizeSelector(selector))
}

// closest 是 Selection.Closest 的宽松版本
func closest(node *goquery.Selection, selector string) *goquery.Selection {
	if strings.TrimSpace(selector) == "" {
		return &goquery.Selection{}
	}
	return node.Closest(normalizeSelector(selector))
}

// ToAbsoluteURL 把相对地址补成绝对地址；已是绝对地址时原样返回
func ToAbsoluteURL(rawURL, baseURL string) string {
	if rawURL == "" {
		return rawURL
	}
	if urlSchemePattern.MatchString(rawURL) {
		return rawURL
	}
	base, err := url.Parse(baseURL)
	if err != nil {
		return rawURL
	}
	ref, err := url.Parse(rawURL)
	if err != nil {
		return rawURL
	}
	return base.ResolveReference(ref).String()
}

// ResolveBaseURL 取 origin，即 protocol 加 host
func ResolveBaseURL(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return rawURL
	}
	return parsed.Scheme + "://" + parsed.Host
}

// ExtractEpisodeNumber 从标题里抠集号；0 表示没抠到，调用方默认取 1
func ExtractEpisodeNumber(name, pattern string) float64 {
	if pattern == "" {
		if m := defaultEpisodePattern.FindStringSubmatch(name); m != nil {
			return parseFloatOrZero(m[1])
		}
		return 0
	}
	if re, err := compileRule(pattern); err == nil {
		if m, err := re.FindStringMatch(name); err == nil && m != nil {
			if group := m.GroupByName("ep"); group != nil && len(group.Captures) > 0 {
				return parseFloatOrZero(group.String())
			}
		}
	}
	if m := anyNumberPattern.FindStringSubmatch(name); m != nil {
		return parseFloatOrZero(m[1])
	}
	return 0
}

// MatchChannelName 匹配频道名，支持 `(?!...)` 负向断言
//
// `(?!` 开头的模式要拆成排除 inner 与匹配 rest 两段
// 结尾 `)` 的位置会让语义变化
func MatchChannelName(name, pattern string) bool {
	if pattern == "" {
		return true
	}
	if strings.HasPrefix(pattern, "(?!") {
		end := strings.Index(pattern, ")")
		if end < 0 {
			return true
		}
		inner := pattern[3:end]
		rest := pattern[end+1:]
		if re, err := compileRule(inner); err == nil {
			if matched, err := re.MatchString(name); err == nil && matched {
				return false
			}
		}
		if rest == "" {
			return true
		}
		if re, err := compileRule(rest); err == nil {
			if matched, err := re.MatchString(name); err == nil {
				return matched
			}
		}
		return true
	}
	if re, err := compileRule(pattern); err == nil {
		if matched, err := re.MatchString(name); err == nil {
			return matched
		}
	}
	return true
}

// DetectMediaFormat 从 URL 推断容器格式
func DetectMediaFormat(rawURL string) MediaFormat {
	lower := strings.ToLower(strings.SplitN(rawURL, "?", 2)[0])
	switch {
	case strings.HasSuffix(lower, ".m3u8"):
		return FormatHLS
	case strings.HasSuffix(lower, ".flv"):
		return FormatFLV
	case strings.HasSuffix(lower, ".mp4"):
		return FormatMP4
	case strings.Contains(lower, ".m3u8"):
		return FormatHLS
	case strings.Contains(lower, ".flv"):
		return FormatFLV
	case strings.Contains(lower, ".mp4"):
		return FormatMP4
	}
	return FormatUnknown
}

// compileRule 编译订阅规则，忽略大小写并带匹配超时
func compileRule(pattern string) (*regexp2.Regexp, error) {
	re, err := regexp2.Compile(pattern, regexp2.IgnoreCase)
	if err != nil {
		return nil, err
	}
	re.MatchTimeout = regexTimeout
	return re, nil
}

// firstGroupOrWhole 复刻 `match.groups?.v || match[0]`
func firstGroupOrWhole(match *regexp2.Match, groupName string) string {
	if group := match.GroupByName(groupName); group != nil && len(group.Captures) > 0 {
		if value := group.String(); value != "" {
			return value
		}
	}
	return match.String()
}

// parseFloatOrZero 对应 `Number(x)` 后判 NaN
func parseFloatOrZero(value string) float64 {
	number, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil {
		return 0
	}
	return number
}

// formatNumber 复刻 JS 的数字转字符串：1 得 "1"，1.5 得 "1.5"
func formatNumber(value float64) string {
	return strconv.FormatFloat(value, 'f', -1, 64)
}

// selectSubjectLinksA 解析 `subjectFormatId: 'a'`：列表项本身就是链接
func selectSubjectLinksA(doc *goquery.Document, selector, baseURL string) []subjectLink {
	results := make([]subjectLink, 0, 16)
	findAll(doc, selector).Each(func(_ int, item *goquery.Selection) {
		title := strings.TrimSpace(item.Text())
		if title == "" {
			title, _ = item.Attr("title")
		}
		if title == "" {
			title, _ = item.Attr("alt")
		}
		link, _ := item.Attr("href")
		if link == "" && item.Is("img") {
			link, _ = item.Closest("a").Attr("href")
		}
		if title == "" || link == "" {
			return
		}
		results = append(results, subjectLink{Title: title, URL: ToAbsoluteURL(link, baseURL)})
	})
	return results
}

// selectSubjectLinksIndexed 解析 `subjectFormatId: 'indexed'`：名称与链接分列两地，按下标对齐
func selectSubjectLinksIndexed(doc *goquery.Document, namesSelector, linksSelector, baseURL string) []subjectLink {
	names := make([]string, 0, 16)
	findAll(doc, namesSelector).Each(func(_ int, item *goquery.Selection) {
		names = append(names, strings.TrimSpace(item.Text()))
	})
	links := make([]string, 0, 16)
	findAll(doc, linksSelector).Each(func(_ int, item *goquery.Selection) {
		href, _ := item.Attr("href")
		links = append(links, href)
	})

	results := make([]subjectLink, 0, len(names))
	for idx, title := range names {
		if title == "" || idx >= len(links) || links[idx] == "" {
			continue
		}
		results = append(results, subjectLink{Title: title, URL: ToAbsoluteURL(links[idx], baseURL)})
	}
	return results
}

// jsonPathScalarString 把 JSONPath 选出的标量转成字符串
//
// encoding/json 把数字解成 float64，官方 css1 的 API 型源返回的正是数字 id（如 {"id":817}），
// 直接 .(string) 断言会静默丢掉整条结果，表现为搜索成功但一条都没有
func jsonPathScalarString(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case float64:
		if typed == math.Trunc(typed) {
			return strconv.FormatInt(int64(typed), 10)
		}
		return strconv.FormatFloat(typed, 'f', -1, 64)
	case json.Number:
		return typed.String()
	case bool:
		return strconv.FormatBool(typed)
	default:
		return ""
	}
}

// ParseSearchResults 解析搜索结果页
func ParseSearchResults(html string, config *SearchConfig, searchURL string) ([]subjectLink, error) {
	baseURL := config.RawBaseURL
	if baseURL == "" {
		baseURL = searchURL
	}
	formatID := config.SubjectFormatID
	if formatID == "" {
		formatID = "a"
	}

	if formatID == "json-path-indexed" && config.SelectorSubjectFormatJSONPathIndexed != nil {
		var document any
		if err := json.Unmarshal([]byte(html), &document); err != nil {
			return nil, err
		}
		selector := config.SelectorSubjectFormatJSONPathIndexed
		names, err := SelectJSONPath(document, selector.SelectNames)
		if err != nil {
			return nil, err
		}
		links, err := SelectJSONPath(document, selector.SelectLinks)
		if err != nil {
			return nil, err
		}
		var covers []any
		if selector.SelectCovers != "" {
			covers, err = SelectJSONPath(document, selector.SelectCovers)
			if err != nil {
				return nil, err
			}
		}
		results := make([]subjectLink, 0, len(names))
		for index, rawTitle := range names {
			title := jsonPathScalarString(rawTitle)
			if strings.TrimSpace(title) == "" {
				continue
			}
			var rawLink string
			if index < len(links) {
				rawLink = jsonPathScalarString(links[index])
			}
			// 官方订阅的 API 型源给裸 id 而非详情地址，linkTemplate 负责渲染成
			// /voddetail/{value}.html 这类路径；已是完整 URL 的值不套模板
			if template := strings.TrimSpace(selector.LinkTemplate); template != "" && rawLink != "" {
				parsed, err := url.Parse(rawLink)
				if err != nil || parsed.Scheme == "" || parsed.Host == "" {
					rawLink = strings.ReplaceAll(template, "{value}", rawLink)
				}
			}
			link := ImageURL(rawLink, baseURL)
			if link == nil {
				continue
			}
			var cover *string
			if index < len(covers) {
				cover = ImageURL(jsonPathScalarString(covers[index]), baseURL)
			}
			results = append(results, subjectLink{Title: strings.TrimSpace(title), URL: *link, Cover: cover})
		}
		return results, nil
	}

	doc, err := goquery.NewDocumentFromReader(strings.NewReader(html))
	if err != nil {
		return nil, err
	}
	readPoster := NewSearchPosterReader(html, baseURL)
	withPoster := func(links []subjectLink) []subjectLink {
		for i := range links {
			links[i].Cover = readPoster(links[i].URL)
		}
		return links
	}

	if formatID == "a" && config.SelectorSubjectFormatA != nil {
		return withPoster(selectSubjectLinksA(doc, config.SelectorSubjectFormatA.SelectLists, baseURL)), nil
	}
	if formatID == "indexed" && config.SelectorSubjectFormatIndexed != nil {
		return withPoster(selectSubjectLinksIndexed(
			doc,
			config.SelectorSubjectFormatIndexed.SelectNames,
			config.SelectorSubjectFormatIndexed.SelectLinks,
			baseURL,
		)), nil
	}
	if formatID != "a" && formatID != "indexed" {
		return nil, fmt.Errorf("不支持的搜索结果格式: %s", formatID)
	}
	return []subjectLink{}, nil
}

// extractEpisodesIndexGrouped 解析按线路分组的详情页
//
// 频道名与剧集列表是两个平行选择器，按下标对齐：第 N 个频道名对应第 N 个列表容器
func extractEpisodesIndexGrouped(doc *goquery.Document, config *ChannelFormatFlattened, baseURL string) []episodeInfo {
	channelNames := make([]string, 0, 8)
	findAll(doc, config.SelectChannelNames).Each(func(_ int, item *goquery.Selection) {
		channelNames = append(channelNames, strings.TrimSpace(item.Text()))
	})

	episodes := make([]episodeInfo, 0, 32)
	findAll(doc, config.SelectEpisodeLists).Each(func(listIndex int, list *goquery.Selection) {
		channelName := ""
		if listIndex < len(channelNames) {
			channelName = channelNames[listIndex]
		}
		if !MatchChannelName(channelName, config.MatchChannelName) {
			return
		}
		findAll(list, config.SelectEpisodesFromList).Each(func(_ int, item *goquery.Selection) {
			title := strings.TrimSpace(item.Text())
			link, _ := item.Attr("href")
			if link == "" && config.SelectEpisodeLinksFromList != "" {
				if found, ok := findAll(item, config.SelectEpisodeLinksFromList).Attr("href"); ok {
					link = found
				} else if found, ok := closest(item, config.SelectEpisodeLinksFromList).Attr("href"); ok {
					link = found
				} else {
					link = ""
				}
			}
			if title == "" || link == "" {
				return
			}
			episodeNumber := ExtractEpisodeNumber(title, config.MatchEpisodeSortFromName)
			displayTitle := title
			if channelName != "" {
				displayTitle = "[" + channelName + "] " + title
			}
			episodes = append(episodes, episodeInfo{
				ID:            channelName + "-" + title + "-" + formatNumber(episodeNumber),
				Title:         displayTitle,
				EpisodeNumber: episodeNumber,
				URL:           ToAbsoluteURL(link, baseURL),
			})
		})
	})
	return episodes
}

// extractEpisodesNoChannel 解析不分线路的详情页
func extractEpisodesNoChannel(doc *goquery.Document, config *ChannelFormatNoChannel, baseURL string) []episodeInfo {
	episodes := make([]episodeInfo, 0, 32)
	findAll(doc, config.SelectEpisodes).Each(func(_ int, item *goquery.Selection) {
		title := strings.TrimSpace(item.Text())
		link, _ := item.Attr("href")
		if link == "" && config.SelectEpisodeLinks != "" {
			if found, ok := findAll(item, config.SelectEpisodeLinks).Attr("href"); ok {
				link = found
			} else if found, ok := closest(item, config.SelectEpisodeLinks).Attr("href"); ok {
				link = found
			} else {
				link = ""
			}
		}
		if title == "" || link == "" {
			return
		}
		episodeNumber := ExtractEpisodeNumber(title, config.MatchEpisodeSortFromName)
		episodes = append(episodes, episodeInfo{
			ID:            title + "-" + formatNumber(episodeNumber),
			Title:         title,
			EpisodeNumber: episodeNumber,
			URL:           ToAbsoluteURL(link, baseURL),
		})
	})
	return episodes
}

// ParseEpisodes 解析详情页的分集列表
func ParseEpisodes(html string, config *SearchConfig, subjectURL string) ([]episodeInfo, error) {
	doc, err := goquery.NewDocumentFromReader(strings.NewReader(html))
	if err != nil {
		return nil, err
	}
	baseURL := ResolveBaseURL(subjectURL)
	channelFormatID := config.ChannelFormatID
	if channelFormatID == "" {
		channelFormatID = "no-channel"
	}

	if channelFormatID == "index-grouped" && config.SelectorChannelFormatFlattened != nil {
		return extractEpisodesIndexGrouped(doc, config.SelectorChannelFormatFlattened, baseURL), nil
	}
	if channelFormatID == "no-channel" && config.SelectorChannelFormatNoChannel != nil {
		return extractEpisodesNoChannel(doc, config.SelectorChannelFormatNoChannel, baseURL), nil
	}
	return []episodeInfo{}, nil
}

// findVideoURL 在页面里找播放地址
func findVideoURL(html string, config *MatchVideo, pageURL string) *videoMatch {
	re, err := compileRule(config.MatchVideoURL)
	if err != nil {
		return nil
	}
	match, err := re.FindStringMatch(html)
	if err != nil || match == nil {
		return nil
	}

	rawURL := firstGroupOrWhole(match, "v")
	if rawURL == "" {
		return nil
	}
	if strings.HasPrefix(rawURL, "url=") {
		rawURL = rawURL[4:]
	}
	// 规则本是给拦截请求用的，作用在整页 HTML 上时贪婪匹配会把周围的引号或标签一起吞进来，
	// 这里按定界符截断
	if idx := strings.IndexAny(rawURL, "\"'<> \t\r\n"); idx >= 0 {
		rawURL = rawURL[:idx]
	}
	rawURL = strings.ReplaceAll(rawURL, "&amp;", "&")
	if rawURL == "" {
		return nil
	}
	absolute := ToAbsoluteURL(rawURL, pageURL)

	return &videoMatch{URL: absolute, Headers: videoHeaders(config, pageURL), Format: DetectMediaFormat(absolute)}
}

// videoHeaders 按 matchVideo.addHeadersToVideo 构造播放请求头
//
// 规则显式写了 referer 时以规则为准，空串表示不带 Referer，不回落；没写才回落到剧集页地址
func videoHeaders(config *MatchVideo, pageURL string) map[string]string {
	headers := map[string]string{}
	if config.AddHeadersToVideo != nil && config.AddHeadersToVideo.Referer != nil {
		if *config.AddHeadersToVideo.Referer != "" {
			headers["Referer"] = *config.AddHeadersToVideo.Referer
		}
	} else {
		headers["Referer"] = pageURL
	}
	if config.AddHeadersToVideo != nil {
		if config.AddHeadersToVideo.UserAgent != "" {
			headers["User-Agent"] = config.AddHeadersToVideo.UserAgent
		}
		if config.AddHeadersToVideo.Origin != "" {
			headers["Origin"] = config.AddHeadersToVideo.Origin
		}
	}
	return headers
}

// playerConfigPattern 定位 MacCMS 播放页里的 player_aaaa 配置起点
var playerConfigPattern = regexp.MustCompile(`player_aaaa\s*=\s*\{`)

// parsePlayerConfig 从 MacCMS 播放页的 player_aaaa 里取播放地址
//
// 这些源站把地址放在固定结构的 JSON 里：
//
//	player_aaaa={"encrypt":0,"url":"https:\/\/play.example.com\/play\/xxx\/index.m3u8",...}
//
// 订阅里的 matchVideoUrl 是给 WebView 拦截请求写的，带 `^` 锚定，作用在整页 HTML 上时
// 前面还有 `"url":"`，永远匹配不到，所以要单独解析这段 JSON
//
// encrypt 语义与官方播放器一致：1 是 URL 编码，2 是 base64，其余按明文
func parsePlayerConfig(htmlText string, config *MatchVideo, pageURL string) *videoMatch {
	loc := playerConfigPattern.FindStringIndex(htmlText)
	if loc == nil {
		return nil
	}
	start := loc[1] - 1 // 回退到 '{'
	decoder := json.NewDecoder(strings.NewReader(htmlText[start:]))
	var payload struct {
		Encrypt json.RawMessage `json:"encrypt"`
		URL     string          `json:"url"`
	}
	if err := decoder.Decode(&payload); err != nil {
		return nil
	}
	rawURL := decodePlayerURL(strings.TrimSpace(payload.URL), string(payload.Encrypt))
	if rawURL == "" {
		return nil
	}
	// 只接受绝对地址与站内绝对路径；其余是站点自定义加密串（`MCZY-…`、encrypt=3 的 hex），
	// 拼成相对路径只会得到 404 的假地址，比解析失败更糟
	lower := strings.ToLower(rawURL)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") &&
		!strings.HasPrefix(rawURL, "/") {
		return nil
	}
	absolute := ToAbsoluteURL(rawURL, pageURL)
	return &videoMatch{URL: absolute, Headers: videoHeaders(config, pageURL), Format: DetectMediaFormat(absolute)}
}

// decodePlayerURL 按 encrypt 字段还原 player_aaaa.url
func decodePlayerURL(raw, encrypt string) string {
	encrypt = strings.Trim(encrypt, `"`)
	switch encrypt {
	case "1":
		if decoded, err := url.PathUnescape(raw); err == nil {
			return decoded
		}
	case "2":
		if decoded, err := base64.StdEncoding.DecodeString(raw); err == nil {
			return string(decoded)
		}
	}
	return raw
}

// ResolveVideoURL 抓剧集页并解析播放地址；配了嵌套规则时再抓一层
//
// userAgent 可选，来源配置指定了 UA 时覆盖默认值
func ResolveVideoURL(ctx context.Context, episodeURL string, config *MatchVideo, userAgent ...string) (*videoMatch, error) {
	ua := ""
	if len(userAgent) > 0 {
		ua = userAgent[0]
	}
	html, err := fetchHTMLWithUserAgent(ctx, episodeURL, config.Cookies, ua)
	if err != nil {
		return nil, err
	}
	if match := firstMatch(html, config, episodeURL); match != nil {
		return resolveFromPlayPage(ctx, match, config, ua), nil
	}

	if !config.EnableNestedURL || config.MatchNestedURL == "" {
		return nil, nil
	}
	nestedRe, err := compileRule(config.MatchNestedURL)
	if err != nil {
		return nil, nil
	}
	nestedMatch, err := nestedRe.FindStringMatch(html)
	if err != nil || nestedMatch == nil || nestedMatch.String() == "" {
		return nil, nil
	}
	nestedURL := ToAbsoluteURL(nestedMatch.String(), episodeURL)
	nestedHTML, err := fetchHTMLWithUserAgent(ctx, nestedURL, config.Cookies, ua)
	if err != nil {
		// 嵌套层失败不判整体失败，按解析不到处理
		return nil, nil
	}
	return resolveFromPlayPage(ctx, firstMatch(nestedHTML, config, nestedURL), config, ua), nil
}

// firstMatch 依次尝试规则正则与 player_aaaa 提取，取第一个命中的
func firstMatch(htmlText string, config *MatchVideo, pageURL string) *videoMatch {
	if match := findVideoURL(htmlText, config, pageURL); match != nil {
		return match
	}
	return parsePlayerConfig(htmlText, config, pageURL)
}

var (
	// pageAbsMediaPattern 匹配页面里引号包裹的绝对媒体地址
	pageAbsMediaPattern = regexp.MustCompile(
		`(?i)["'](https?://[^"'\s<>]+?\.(?:m3u8|mp4|flv|mkv)(?:\?[^"'\s<>]*)?)["']`)
	// pageRelMediaPattern 匹配页面里引号包裹的站内相对媒体地址
	pageRelMediaPattern = regexp.MustCompile(
		`(?i)["'](/[^"'\s<>]+?\.(?:m3u8|mp4|flv|mkv)(?:\?[^"'\s<>]*)?)["']`)
)

// resolveFromPlayPage 把播放页地址再抓一层，从页面脚本里提取真实媒体地址
//
// 部分源站的 player_aaaa.url 给的是自己的播放页（`/play/<id>.html`），真链写在内联脚本里；
// 只在拿到的地址不像媒体地址时多抓一次，正常源站零额外开销
func resolveFromPlayPage(ctx context.Context, match *videoMatch, config *MatchVideo, userAgent string) *videoMatch {
	if match == nil || match.Format != FormatUnknown {
		return match
	}
	lower := strings.ToLower(match.URL)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return match
	}
	htmlText, err := fetchHTMLWithUserAgent(ctx, match.URL, config.Cookies, userAgent)
	if err != nil || htmlText == "" {
		return match
	}
	// 内联脚本常把斜杠转义成 \/，先还原再匹配
	htmlText = strings.ReplaceAll(htmlText, `\/`, "/")
	var found string
	if m := pageAbsMediaPattern.FindStringSubmatch(htmlText); len(m) > 1 {
		found = m[1]
	} else if m := pageRelMediaPattern.FindStringSubmatch(htmlText); len(m) > 1 {
		found = ToAbsoluteURL(m[1], match.URL)
	}
	if found == "" {
		return match
	}
	return &videoMatch{URL: found, Headers: match.Headers, Format: DetectMediaFormat(found)}
}
