package kazumi

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"strconv"

	"zviewer/backend/internal/anisubs"
	"zviewer/backend/internal/netutil"
)

// Provider 工厂
//
// 一个 provider 是一份规则加一个 id；searchMode / chapterMode 各自决定走 XPath 抓页面
// 还是 JSON 接口，两种可混搭

// keywordPattern 是规则里搜索词的占位符
var keywordPattern = regexp.MustCompile(`@keyword`)

// episodeNumberPattern 是 Kazumi 的集号规则：`第 N 话/集`，否则取第一段数字
//
// 不能复用 anisubs.ExtractEpisodeNumber，那边只有 `第 N 话/集`，命不中返回 0；
// Kazumi 带 `|(\d+)` 默认分支，`EP12` 要得 12
var episodeNumberPattern = regexp.MustCompile(`第\s*(\d+(?:\.\d+)?)\s*[话集]|(\d+(?:\.\d+)?)`)

// extractEpisodeNumber 抠集号；0 表示没抠到
func extractEpisodeNumber(name string) float64 {
	match := episodeNumberPattern.FindStringSubmatch(name)
	if match == nil {
		return 0
	}
	value := match[1]
	if value == "" {
		value = match[2]
	}
	number, err := strconv.ParseFloat(value, 64)
	if err != nil {
		return 0
	}
	return number
}

// searchResultLimit 是单站搜索结果上限
const searchResultLimit = 20

// ruleProvider 是基于一份 Kazumi 规则的 provider
type ruleProvider struct {
	id   string
	rule *Rule
}

// newProvider 用规则构造 provider
func newProvider(sourceID string, rule *Rule) Provider {
	return &ruleProvider{id: sourceID, rule: rule}
}

func (p *ruleProvider) Name() string { return p.rule.Name }

// Search 搜索番剧
func (p *ruleProvider) Search(ctx context.Context, keyword string) ([]SearchResult, error) {
	if usesAPISearch(p.rule) {
		items, err := APISearch(ctx, p.rule, keyword)
		if err != nil {
			return nil, err
		}
		seen := make(map[string]bool, len(items))
		results := make([]SearchResult, 0, len(items))
		for _, item := range items {
			// API 模式：source 保留 searchApiConfig.sourcePath 的原值，chapterApiConfig 与
			// episodePage 的 @source 都引用它；扩写成详情页 URL 会让 Supabase RPC 类接口回 400
			src := item.Src
			if src == "" || seen[src] {
				continue
			}
			seen[src] = true
			results = append(results, SearchResult{
				ID:     src,
				Title:  item.Name,
				Source: p.id,
			})
			if len(results) >= searchResultLimit {
				break
			}
		}
		return results, nil
	}

	searchURL := keywordPattern.ReplaceAllStringFunc(p.rule.SearchURL, func(string) string {
		return netutil.EncodeURIComponent(keyword)
	})
	referer := firstNonEmpty(p.rule.Referer, p.rule.BaseURL)
	// usePost：把搜索地址的 query 转成 x-www-form-urlencoded 表单 POST，路径保持原样
	targetURL, method, contentType, body := searchURL, "", "", ""
	if p.rule.UsePost {
		parsed, err := url.Parse(searchURL)
		if err != nil {
			return nil, fmt.Errorf("搜索 URL 无效: %s", searchURL)
		}
		form := parsed.Query()
		parsed.RawQuery = ""
		targetURL = parsed.String()
		method = "POST"
		contentType = "application/x-www-form-urlencoded"
		body = form.Encode()
	}
	markup, err := fetchRuleHTML(ctx, targetURL, p.rule, referer, method, contentType, body)
	if err != nil {
		return nil, err
	}
	document, err := parseHTMLDocument(markup)
	if err != nil {
		return nil, err
	}

	// 封面多为懒加载，复用 ani-subs 的读取器：从详情链接往上爬，遇到同层别的番就停
	readPoster := anisubs.NewSearchPosterReader(markup, searchURL)

	results := make([]SearchResult, 0, 20)
	seen := make(map[string]bool, 20)
	for _, node := range document.selectXPath(nil, p.rule.SearchList) {
		nameNodes := document.selectXPath(node.node, p.rule.SearchName)
		resultNodes := document.selectXPath(node.node, p.rule.SearchResult)
		title := ""
		if len(nameNodes) > 0 {
			title = nameNodes[0].text()
		}
		link := ""
		if len(resultNodes) > 0 {
			target := resultNodes[0]
			link = target.text()
			if href, ok := target.attr("href"); ok {
				link = href
			}
			link = absoluteURL(link, searchURL)
		}
		if title == "" || link == "" || seen[link] {
			continue
		}
		seen[link] = true
		results = append(results, SearchResult{
			ID:     link,
			Title:  title,
			Cover:  readPoster(link),
			Source: p.id,
		})
		if len(results) >= searchResultLimit {
			break
		}
	}
	return results, nil
}

// Episodes 取分集列表
func (p *ruleProvider) Episodes(ctx context.Context, identifier string) ([]Episode, error) {
	// 归一化详情地址：旧规则给绝对 URL（幂等），API 规则可能给裸 id
	subjectURL := normalizeEpisodeURL(p.rule.BaseURL, identifier)

	if usesAPIChapters(p.rule) {
		// API 选集的 @source 必须与搜索下发的原值一致，不能用归一化后的详情页 URL
		roads, err := APIChapters(ctx, p.rule, identifier)
		if err != nil {
			return nil, err
		}
		episodes := make([]Episode, 0, 16)
		for _, road := range roads {
			for index, episodeURL := range road.URLs {
				title := ""
				if index < len(road.Titles) {
					title = road.Titles[index]
				}
				episodeNumber := extractEpisodeNumber(title)
				episodes = append(episodes, Episode{
					ID:             title + "-" + formatNumber(episodeNumber) + "-" + episodeURL,
					Title:          title,
					EpisodeNumber:  episodeNumberOrOne(episodeNumber),
					PlaybackParams: map[string]any{"episodeUrl": episodeURL},
				})
			}
		}
		return episodes, nil
	}

	markup, err := fetchRuleHTML(ctx, subjectURL, p.rule, firstNonEmpty(p.rule.Referer, p.rule.BaseURL), "", "", "")
	if err != nil {
		return nil, err
	}
	document, err := parseHTMLDocument(markup)
	if err != nil {
		return nil, err
	}
	// 分集页基址取 origin 而非详情页地址，规则里的 href 常是 `/play/123-1-1.html` 这类根相对路径
	baseURL := originOf(subjectURL)

	episodes := make([]Episode, 0, 24)
	for _, road := range document.selectXPath(nil, p.rule.ChapterRoads) {
		for _, node := range document.selectXPath(road.node, p.rule.ChapterResult) {
			title := node.text()
			link := title
			if href, ok := node.attr("href"); ok {
				link = href
			}
			link = absoluteURL(link, baseURL)
			if title == "" || link == "" {
				continue
			}
			episodeNumber := extractEpisodeNumber(title)
			episodes = append(episodes, Episode{
				ID:             title + "-" + formatNumber(episodeNumber) + "-" + link,
				Title:          title,
				EpisodeNumber:  episodeNumberOrOne(episodeNumber),
				PlaybackParams: map[string]any{"episodeUrl": link},
			})
		}
	}
	return episodes, nil
}

// PlaybackURL 解析播放地址
func (p *ruleProvider) PlaybackURL(ctx context.Context, episode Episode) (*PlaybackURL, error) {
	episodeURL, _ := episode.PlaybackParams["episodeUrl"].(string)
	if episodeURL == "" {
		return nil, errEmptyEpisodeURL
	}

	headers := map[string]string{
		"Referer": firstNonEmpty(p.rule.Referer, p.rule.BaseURL),
	}
	if p.rule.UserAgent != "" {
		headers["User-Agent"] = p.rule.UserAgent
	}

	// episodeUrlPath 可能直接产出媒体地址（.m3u8/.mp4/.flv），不必再当播放页抓一遍
	if format := anisubs.DetectMediaFormat(episodeURL); format != anisubs.FormatUnknown {
		return &PlaybackURL{URL: episodeURL, Headers: headers, Format: string(format)}, nil
	}

	resolved, err := resolveVideoURL(ctx, episodeURL, p.rule)
	if err != nil {
		return nil, err
	}
	if resolved == nil {
		return nil, nil
	}
	return &PlaybackURL{URL: resolved.URL, Headers: headers, Format: resolved.Format}, nil
}

// episodeNumberOrOne 复刻 `episodeNumber || 1`
func episodeNumberOrOne(value float64) float64 {
	if value == 0 {
		return 1
	}
	return value
}
