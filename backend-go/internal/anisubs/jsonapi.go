package anisubs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/webfetch"
)

// json-api 工厂的配置结构，对齐 Animeko JsonApiSearchConfig
//
// 站点用 HTTP JSON 接口提供搜索、条目与播放地址，三个阶段各一组模板请求 + JSONPath。
// 播放地址有时效，只在播放前请求；模板变量按位置转义：URL 做片段编码，body 做 JSON 字符串转义

// JSONAPIRequestConfig 是一个阶段的请求模板
type JSONAPIRequestConfig struct {
	URL     string `json:"url"`
	Method  string `json:"method"`
	Headers string `json:"headers"`
	Body    string `json:"body"`
}

// JSONAPISearchStage 是搜索阶段配置
type JSONAPISearchStage struct {
	Request            JSONAPIRequestConfig `json:"request"`
	PageSize           int                  `json:"pageSize"`
	SelectItems        string               `json:"selectItems"`
	SelectName         string               `json:"selectName"`
	SelectID           string               `json:"selectId"`
	SelectAliases      string               `json:"selectAliases"`
	SubjectURLTemplate string               `json:"subjectUrlTemplate"`
}

// JSONAPIGroupedFormat 是 grouped 线路格式配置
type JSONAPIGroupedFormat struct {
	SelectChannels    string `json:"selectChannels"`
	SelectChannelName string `json:"selectChannelName"`
}

// JSONAPIEpisodeFields 描述怎样从响应里读出一集
type JSONAPIEpisodeFields struct {
	SelectEpisodes           string `json:"selectEpisodes"`
	SelectName               string `json:"selectName"`
	SelectID                 string `json:"selectId"`
	SelectSort               string `json:"selectSort"`
	SelectType               string `json:"selectType"`
	TypeMapping              string `json:"typeMapping"`
	MatchEpisodeSortFromName string `json:"matchEpisodeSortFromName"`
	NameTemplate             string `json:"nameTemplate"`
	EpisodeURLTemplate       string `json:"episodeUrlTemplate"`
	SelectVideoURL           string `json:"selectVideoUrl"`
}

// JSONAPISubjectStage 是条目阶段配置（线路与剧集）
type JSONAPISubjectStage struct {
	Request              JSONAPIRequestConfig  `json:"request"`
	ChannelFormatID      string                `json:"channelFormatId"`
	ChannelFormatGrouped *JSONAPIGroupedFormat `json:"channelFormatGrouped"`
	Episodes             JSONAPIEpisodeFields  `json:"episodes"`
}

// JSONAPIPlayStage 是播放阶段配置
type JSONAPIPlayStage struct {
	Request                  JSONAPIRequestConfig `json:"request"`
	SelectCandidates         string               `json:"selectCandidates"`
	SelectCandidateChannel   string               `json:"selectCandidateChannel"`
	SelectVideoURL           string               `json:"selectVideoUrl"`
	FallbackToFirstCandidate *bool                `json:"fallbackToFirstCandidate"`
	Referer                  string               `json:"referer"`
	VideoHeaders             string               `json:"videoHeaders"`
}

// jsonAPIProvider 是 json-api 数据源
type jsonAPIProvider struct {
	sourceID string
	name     string
	config   *SearchConfig

	mu          sync.Mutex
	lastRequest time.Time
}

// NewJSONAPIProvider 构造 json-api 数据源；缺少搜索阶段配置时返回 nil
func NewJSONAPIProvider(sourceID, displayName string, config *SearchConfig) Provider {
	if config == nil || config.JSONAPISearch == nil {
		return nil
	}
	return &jsonAPIProvider{sourceID: sourceID, name: displayName, config: config}
}

func (p *jsonAPIProvider) Name() string { return p.name }

// jsonAPIRequestInterval 是默认请求间隔，与上游 requestInterval 默认值一致
const jsonAPIRequestInterval = time.Second

// waitRequestSlot 按 requestInterval 串行化请求，避免同一源短时间连打被网关限流
func (p *jsonAPIProvider) waitRequestSlot(ctx context.Context) error {
	interval := time.Duration(p.config.RequestInterval) * time.Millisecond
	if interval <= 0 {
		interval = jsonAPIRequestInterval
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.lastRequest.IsZero() {
		if wait := interval - time.Since(p.lastRequest); wait > 0 {
			timer := time.NewTimer(wait)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-timer.C:
			}
		}
	}
	p.lastRequest = time.Now()
	return nil
}

// 模板变量与转义

var jsonAPITemplateVar = regexp.MustCompile(`\{([A-Za-z_][A-Za-z0-9_]*)\}`)

// substituteJSONAPITemplate 把 {var} 替换成变量值；未知变量原样保留
func substituteJSONAPITemplate(template string, variables map[string]string, escape func(string) string) string {
	if !strings.Contains(template, "{") {
		return template
	}
	return jsonAPITemplateVar.ReplaceAllStringFunc(template, func(match string) string {
		name := match[1 : len(match)-1]
		value, ok := variables[name]
		if !ok {
			return match
		}
		return escape(value)
	})
}

// escapeJSONAPIURLComponent 做 URL 片段编码：只保留 RFC 3986 unreserved 字符
func escapeJSONAPIURLComponent(value string) string {
	const hex = "0123456789ABCDEF"
	var builder strings.Builder
	for i := 0; i < len(value); i++ {
		char := value[i]
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '-' || char == '.' || char == '_' || char == '~' {
			builder.WriteByte(char)
			continue
		}
		builder.WriteByte('%')
		builder.WriteByte(hex[char>>4])
		builder.WriteByte(hex[char&0x0F])
	}
	return builder.String()
}

// escapeJSONAPIJSONString 按 JSON 字符串内容转义（不含两侧引号）
func escapeJSONAPIJSONString(value string) string {
	quoted, err := json.Marshal(value)
	if err != nil {
		return value
	}
	return string(quoted[1 : len(quoted)-1])
}

func escapeJSONAPIRaw(value string) string { return value }

// extractTemplateVars 从按模板生成的地址里反解变量
//
// 用于把搜索下发的条目地址还原成站点 id；字面部分逐字匹配，变量匹配至少一个字符
func extractTemplateVars(template, text string) map[string]string {
	if template == "" {
		return nil
	}
	matches := jsonAPITemplateVar.FindAllStringSubmatchIndex(template, -1)
	if len(matches) == 0 {
		if template == text {
			return map[string]string{}
		}
		return nil
	}
	var pattern strings.Builder
	pattern.WriteString("^")
	names := make([]string, 0, len(matches))
	last := 0
	for _, match := range matches {
		pattern.WriteString(regexp.QuoteMeta(template[last:match[0]]))
		pattern.WriteString("(.+?)")
		names = append(names, template[match[2]:match[3]])
		last = match[1]
	}
	pattern.WriteString(regexp.QuoteMeta(template[last:]))
	pattern.WriteString("$")
	re, err := regexp.Compile(pattern.String())
	if err != nil {
		return nil
	}
	found := re.FindStringSubmatch(text)
	if found == nil {
		return nil
	}
	result := make(map[string]string, len(names))
	for index, name := range names {
		value := found[index+1]
		if existing, ok := result[name]; ok && existing != value {
			return nil
		}
		result[name] = value
	}
	return result
}

// 请求头行解析

type jsonAPIHeader struct {
	name  string
	value string
}

// parseJSONAPIHeaderLines 解析 `Name: Value` 多行文本，空行与无冒号的行忽略
func parseJSONAPIHeaderLines(text string) []jsonAPIHeader {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	headers := make([]jsonAPIHeader, 0, len(lines))
	for _, line := range lines {
		index := strings.Index(line, ":")
		if index <= 0 {
			continue
		}
		name := strings.TrimSpace(line[:index])
		if name == "" {
			continue
		}
		headers = append(headers, jsonAPIHeader{name: name, value: strings.TrimSpace(line[index+1:])})
	}
	return headers
}

// mergeJSONAPIHeaders 合并两组请求头，同名（忽略大小写）时后者覆盖前者
func mergeJSONAPIHeaders(common, specific []jsonAPIHeader) []jsonAPIHeader {
	merged := make([]jsonAPIHeader, 0, len(common)+len(specific))
	indexByName := make(map[string]int, len(common)+len(specific))
	for _, header := range append(append([]jsonAPIHeader{}, common...), specific...) {
		key := strings.ToLower(header.name)
		if index, ok := indexByName[key]; ok {
			merged[index] = header
			continue
		}
		indexByName[key] = len(merged)
		merged = append(merged, header)
	}
	return merged
}

// 请求与 JSON 解析

func jsonAPIStageRequestURL(baseURL, urlTemplate string, variables map[string]string) string {
	rendered := strings.TrimSpace(substituteJSONAPITemplate(urlTemplate, variables, escapeJSONAPIURLComponent))
	if rendered == "" {
		return ""
	}
	if isAbsoluteHTTPURL(rendered) {
		return rendered
	}
	base := strings.TrimSpace(baseURL)
	if base == "" {
		return rendered
	}
	parsedBase, err := url.Parse(base)
	if err != nil {
		return rendered
	}
	if !strings.HasSuffix(base, "/") && !strings.HasPrefix(rendered, "/") {
		parsedBase.Path += "/"
	}
	reference, err := url.Parse(rendered)
	if err != nil {
		return rendered
	}
	return parsedBase.ResolveReference(reference).String()
}

func isAbsoluteHTTPURL(value string) bool {
	lower := strings.ToLower(strings.TrimSpace(value))
	return strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")
}

// fetchJSON 执行一个阶段的请求并返回解析后的 JSON；404 与空响应视为没有结果
func (p *jsonAPIProvider) fetchJSON(ctx context.Context, stage JSONAPIRequestConfig, variables map[string]string, baseURL string) (any, error) {
	if strings.TrimSpace(stage.URL) == "" {
		return nil, nil
	}
	if err := p.waitRequestSlot(ctx); err != nil {
		return nil, err
	}
	target := jsonAPIStageRequestURL(baseURL, stage.URL, variables)
	if target == "" {
		return nil, errors.New("json-api 请求地址为空")
	}
	method := strings.ToUpper(strings.TrimSpace(stage.Method))
	if method == "" {
		method = "GET"
	}
	headers := buildJSONAPIHeaders(p.config, stage, variables)
	body := ""
	if method != "GET" && strings.TrimSpace(stage.Body) != "" {
		body = substituteJSONAPITemplate(stage.Body, variables, escapeJSONAPIJSONString)
	}
	result := webfetch.Fetch(ctx, target, webfetch.Options{
		Method:  method,
		Headers: headers,
		Body:    body,
		Timeout: 20 * time.Second,
	})
	if result.Status == 404 {
		return nil, nil
	}
	if !result.OK {
		return nil, fmt.Errorf("请求失败 [%d]: %s%s", result.Status, target, requestErrorSuffix(result))
	}
	if strings.TrimSpace(result.Body) == "" {
		return nil, nil
	}
	var document any
	if err := json.Unmarshal([]byte(result.Body), &document); err != nil {
		return nil, fmt.Errorf("返回内容不是合法 JSON: %v", err)
	}
	return document, nil
}

// buildJSONAPIHeaders 合并公共请求头与阶段请求头；UA 单独处理避免出现重复头
func buildJSONAPIHeaders(config *SearchConfig, stage JSONAPIRequestConfig, variables map[string]string) map[string]string {
	headers := map[string]string{
		"Accept":     "application/json",
		"User-Agent": defaultUserAgent,
	}
	if strings.TrimSpace(config.UserAgent) != "" {
		headers["User-Agent"] = strings.TrimSpace(config.UserAgent)
	}
	contentType := ""
	for _, header := range mergeJSONAPIHeaders(
		parseJSONAPIHeaderLines(config.Headers),
		parseJSONAPIHeaderLines(stage.Headers),
	) {
		value := substituteJSONAPITemplate(header.value, variables, escapeJSONAPIRaw)
		switch {
		case strings.EqualFold(header.name, "User-Agent"):
			if value != "" {
				headers["User-Agent"] = value
			}
		case strings.EqualFold(header.name, "Content-Type"):
			contentType = value
		default:
			headers[header.name] = value
		}
	}
	if contentType != "" {
		headers["Content-Type"] = contentType
	} else {
		headers["Content-Type"] = "application/json"
	}
	return headers
}

// jsonAPISelect 执行受限 JSONPath，返回所有命中值（含 nil 占位）
func jsonAPISelect(document any, expression string) []any {
	expression = strings.TrimSpace(expression)
	if expression == "" {
		return nil
	}
	values, err := SelectJSONPath(document, expression)
	if err != nil {
		return nil
	}
	return values
}

// jsonAPIFirst 取第一个非空命中值；表达式为空时用 fallback
func jsonAPIFirst(document any, expression, fallback string) any {
	if strings.TrimSpace(expression) == "" {
		expression = fallback
	}
	for _, value := range jsonAPISelect(document, expression) {
		if value != nil {
			return value
		}
	}
	return nil
}

// jsonScalarText 把 JSON 标量转成字符串：字符串去空白，数字按原样，数组/对象取第一个值
func jsonScalarText(value any) string {
	switch typed := value.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(typed)
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64)
	case bool:
		if typed {
			return "true"
		}
		return "false"
	case []any:
		if len(typed) > 0 {
			return jsonScalarText(typed[0])
		}
		return ""
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for key := range typed {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			if text := jsonScalarText(typed[key]); text != "" {
				return text
			}
		}
		return ""
	}
	return ""
}

// Search 搜索番剧
func (p *jsonAPIProvider) Search(ctx context.Context, keyword string) ([]SearchResult, error) {
	stage := p.config.JSONAPISearch
	if stage == nil {
		return nil, errors.New("数据源缺少 search 配置")
	}
	term := strings.TrimSpace(keyword)
	if p.config.SearchRemoveSpecial {
		term = strings.TrimSpace(specialCharPattern.ReplaceAllString(term, " "))
	}
	if p.config.SearchUseOnlyFirstWord {
		if words := strings.Fields(term); len(words) > 0 {
			term = words[0]
		}
	}
	if term == "" {
		return []SearchResult{}, nil
	}
	pageSize := stage.PageSize
	if pageSize <= 0 {
		pageSize = 20
	}
	variables := map[string]string{
		"keyword":  term,
		"page":     "1",
		"pageSize": strconv.Itoa(pageSize),
	}
	document, err := p.fetchJSON(ctx, stage.Request, variables, p.config.BaseURL)
	if err != nil {
		return nil, err
	}
	if document == nil {
		return []SearchResult{}, nil
	}

	items := jsonAPISelect(document, defaultString(stage.SelectItems, "$[*]"))
	seen := make(map[string]struct{}, len(items))
	results := make([]SearchResult, 0, len(items))
	for _, item := range items {
		if item == nil {
			continue
		}
		id := jsonScalarText(jsonAPIFirst(item, stage.SelectID, "$.id"))
		title := jsonScalarText(jsonAPIFirst(item, stage.SelectName, "$.title"))
		if id == "" || title == "" {
			continue
		}
		subjectURL := substituteJSONAPITemplate(stage.SubjectURLTemplate, map[string]string{"id": id}, escapeJSONAPIRaw)
		if subjectURL == "" {
			subjectURL = id
		}
		if !isAbsoluteHTTPURL(subjectURL) {
			subjectURL = jsonAPIStageRequestURL(p.config.BaseURL, subjectURL, nil)
		}
		if _, exists := seen[subjectURL]; exists {
			continue
		}
		seen[subjectURL] = struct{}{}
		results = append(results, SearchResult{
			ID:     subjectURL,
			Title:  title,
			Source: p.sourceID,
		})
		if len(results) >= 20 {
			break
		}
	}
	return results, nil
}

func defaultString(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

// Episodes 取条目下的剧集列表
func (p *jsonAPIProvider) Episodes(ctx context.Context, identifier string) ([]Episode, error) {
	stage := p.config.JSONAPISubject
	if stage == nil {
		return nil, errors.New("数据源缺少 subject 配置")
	}
	subjectID := jsonAPIExtractSubjectID(p.config.JSONAPISearch.SubjectURLTemplate, identifier)
	if subjectID == "" {
		subjectID = identifier
	}
	variables := map[string]string{
		"id":   subjectID,
		"url":  identifier,
		"name": "",
	}
	document, err := p.fetchJSON(ctx, stage.Request, variables, p.config.BaseURL)
	if err != nil {
		return nil, err
	}
	if document == nil {
		return []Episode{}, nil
	}

	formatID := strings.TrimSpace(stage.ChannelFormatID)
	if formatID == "" {
		formatID = "no-channel"
	}
	episodes := make([]Episode, 0, 12)
	appendChannel := func(document any, channelName, channelMatch string) {
		parsed := parseJSONAPIEpisodes(document, stage.Episodes, subjectID, identifier, channelName, channelMatch)
		episodes = append(episodes, parsed...)
	}
	switch formatID {
	case "no-channel":
		appendChannel(document, "", "")
	case "grouped":
		grouped := stage.ChannelFormatGrouped
		if grouped == nil {
			return nil, errors.New("数据源缺少 channelFormatGrouped 配置")
		}
		channels := jsonAPISelect(document, defaultString(grouped.SelectChannels, "$.lines[*]"))
		for _, channel := range channels {
			if channel == nil {
				continue
			}
			name := jsonScalarText(jsonAPIFirst(channel, grouped.SelectChannelName, "$.name"))
			if name == "" {
				continue
			}
			appendChannel(channel, name, name)
		}
	case "declared":
		// 声明式线路：响应只有一份剧集列表，每条声明线路各展开一份，播放时按 channelMatch 选候选
		return nil, errors.New("暂不支持 declared 线路格式")
	default:
		return nil, fmt.Errorf("不支持的线路格式: %s", formatID)
	}
	return episodes, nil
}

// jsonAPIExtractSubjectID 从条目地址反解站点 id
func jsonAPIExtractSubjectID(template, identifier string) string {
	if strings.TrimSpace(template) == "" {
		return identifier
	}
	variables := extractTemplateVars(template, identifier)
	if variables == nil {
		return identifier
	}
	return variables["id"]
}

// defaultJSONAPITypeMapping 是上游默认的类型映射
const defaultJSONAPITypeMapping = "main=MainStory\nsp=SP\nova=OVA\noad=OAD\nmovie=MainStory\nex=SP"

// parseJSONAPIEpisodeTypes 解析 `站点值=类型` 行，键统一小写
func parseJSONAPIEpisodeTypes(mapping string) map[string]string {
	result := make(map[string]string)
	for _, line := range strings.Split(strings.ReplaceAll(mapping, "\r\n", "\n"), "\n") {
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(parts[0]))
		value := strings.TrimSpace(parts[1])
		if key == "" || value == "" {
			continue
		}
		result[key] = value
	}
	return result
}

// parseJSONAPISortFromName 按规则正则从标题解析集号文本
func parseJSONAPISortFromName(name, pattern string) string {
	if pattern != "" {
		if re, err := compileRule(pattern); err == nil {
			if match, err := re.FindStringMatch(name); err == nil && match != nil {
				if group := match.GroupByName("ep"); group != nil && len(group.Captures) > 0 {
					return strings.TrimSpace(group.String())
				}
				return strings.TrimSpace(match.String())
			}
		}
	}
	if match := anyNumberPattern.FindStringSubmatch(name); match != nil {
		return match[1]
	}
	return ""
}

// parseJSONAPIEpisodes 解析一个线路（或根响应）下的剧集列表
func parseJSONAPIEpisodes(document any, fields JSONAPIEpisodeFields, subjectID, subjectURL, channelName, channelMatch string) []Episode {
	items := jsonAPISelect(document, defaultString(fields.SelectEpisodes, "$[*]"))
	typeMapping := fields.TypeMapping
	if strings.TrimSpace(typeMapping) == "" {
		typeMapping = defaultJSONAPITypeMapping
	}
	typeMap := parseJSONAPIEpisodeTypes(typeMapping)
	nameTemplate := fields.NameTemplate
	if nameTemplate == "" {
		nameTemplate = "{sort} {name}"
	}
	episodes := make([]Episode, 0, len(items))
	for _, item := range items {
		if item == nil {
			continue
		}
		id := jsonScalarText(jsonAPIFirst(item, fields.SelectID, "$.id"))
		if id == "" {
			continue
		}
		rawName := jsonScalarText(jsonAPIFirst(item, fields.SelectName, "$.title"))
		sortRaw := jsonScalarText(jsonAPIFirst(item, fields.SelectSort, "$.episode_number"))
		typeRaw := strings.ToLower(jsonScalarText(jsonAPIFirst(item, fields.SelectType, "$.kind")))
		sortText := sortRaw
		if sortText == "" {
			sortText = parseJSONAPISortFromName(rawName, fields.MatchEpisodeSortFromName)
		}
		if mapped, ok := typeMap[typeRaw]; ok && mapped != "" && !strings.EqualFold(mapped, "MainStory") {
			if sortText == "" || !strings.HasPrefix(strings.ToUpper(sortText), strings.ToUpper(mapped)) {
				sortText = mapped + sortText
			}
		}
		number := parseFloatOrZero(anyNumberPattern.FindString(sortText))
		if number == 0 {
			number = parseFloatOrZero(parseJSONAPISortFromName(rawName, fields.MatchEpisodeSortFromName))
		}
		if number == 0 {
			number = 1
		}
		title := strings.TrimSpace(substituteJSONAPITemplate(nameTemplate, map[string]string{
			"name": rawName,
			"sort": sortText,
			"id":   id,
		}, escapeJSONAPIRaw))
		if title == "" {
			title = rawName
			if title == "" {
				title = id
			}
		}
		episodeURL := substituteJSONAPITemplate(fields.EpisodeURLTemplate, map[string]string{
			"id":        id,
			"subjectId": subjectID,
		}, escapeJSONAPIRaw)
		if episodeURL == "" {
			episodeURL = id
		}
		params := map[string]any{
			"episodeUrl":   episodeURL,
			"episodeId":    id,
			"subjectId":    subjectID,
			"subjectUrl":   subjectURL,
			"channel":      channelName,
			"channelMatch": channelMatch,
		}
		if fields.SelectVideoURL != "" {
			if direct := jsonScalarText(jsonAPIFirst(item, fields.SelectVideoURL, "")); isAbsoluteHTTPURL(direct) {
				params["videoUrl"] = direct
			}
		}
		episodes = append(episodes, Episode{
			ID:             episodeURL,
			Title:          title,
			EpisodeNumber:  number,
			PlaybackParams: params,
		})
	}
	return episodes
}

// PlaybackURL 播放前请求播放阶段接口取视频地址
func (p *jsonAPIProvider) PlaybackURL(ctx context.Context, episode Episode) (*PlaybackURL, error) {
	params := episode.PlaybackParams
	if params == nil {
		params = map[string]any{}
	}
	play := p.config.JSONAPIPlay
	variables := map[string]string{
		"id":           stringParam(params, "episodeId"),
		"url":          stringParam(params, "episodeUrl"),
		"name":         episode.Title,
		"subjectId":    stringParam(params, "subjectId"),
		"subjectUrl":   stringParam(params, "subjectUrl"),
		"subjectName":  "",
		"channel":      stringParam(params, "channel"),
		"channelMatch": stringParam(params, "channelMatch"),
	}

	direct := stringParam(params, "videoUrl")
	if direct == "" && play != nil && strings.TrimSpace(play.Request.URL) != "" {
		document, err := p.fetchJSON(ctx, play.Request, variables, p.config.BaseURL)
		if err != nil {
			return nil, err
		}
		if document == nil {
			return nil, nil
		}
		selected := selectJSONAPIVideoURL(document, play, variables["channelMatch"])
		if selected == "" {
			return nil, nil
		}
		direct = selected
	}
	if !isAbsoluteHTTPURL(direct) {
		return nil, nil
	}
	headers := buildJSONAPIVideoHeaders(play, variables)
	return &PlaybackURL{
		URL:     direct,
		Headers: headers,
		Format:  string(DetectMediaFormat(direct)),
	}, nil
}

func stringParam(params map[string]any, key string) string {
	value, ok := params[key]
	if !ok || value == nil {
		return ""
	}
	if text, ok := value.(string); ok {
		return text
	}
	return fmt.Sprint(value)
}

// selectJSONAPIVideoURL 按线路匹配值从候选里选视频地址
//
// 没有候选数组时整个响应就是一个视频；有候选时优先匹配 channelMatch（忽略大小写），
// 找不到再按 fallbackToFirstCandidate（缺省 true）退回第一条
func selectJSONAPIVideoURL(document any, play *JSONAPIPlayStage, channelMatch string) string {
	if play == nil {
		return ""
	}
	videoURLExpr := defaultString(play.SelectVideoURL, "$.url")
	if strings.TrimSpace(play.SelectCandidates) == "" {
		value := jsonScalarText(jsonAPIFirst(document, videoURLExpr, "$.url"))
		if isAbsoluteHTTPURL(value) {
			return value
		}
		return ""
	}
	type candidate struct {
		url     string
		channel string
	}
	rawCandidates := jsonAPISelect(document, play.SelectCandidates)
	candidates := make([]candidate, 0, len(rawCandidates))
	for _, rawCandidate := range rawCandidates {
		if rawCandidate == nil {
			continue
		}
		videoURL := jsonScalarText(jsonAPIFirst(rawCandidate, videoURLExpr, "$.url"))
		if !isAbsoluteHTTPURL(videoURL) {
			continue
		}
		channel := ""
		if strings.TrimSpace(play.SelectCandidateChannel) != "" {
			channel = jsonScalarText(jsonAPIFirst(rawCandidate, play.SelectCandidateChannel, ""))
		}
		candidates = append(candidates, candidate{url: videoURL, channel: channel})
	}
	if len(candidates) == 0 {
		return ""
	}
	if channelMatch == "" || strings.TrimSpace(play.SelectCandidateChannel) == "" {
		return candidates[0].url
	}
	for _, item := range candidates {
		if strings.EqualFold(item.channel, channelMatch) {
			return item.url
		}
	}
	fallback := true
	if play.FallbackToFirstCandidate != nil {
		fallback = *play.FallbackToFirstCandidate
	}
	if fallback {
		return candidates[0].url
	}
	return ""
}

// buildJSONAPIVideoHeaders 构造播放请求头：play.referer 与 play.videoHeaders（同名以 videoHeaders 为准）
//
// 接口的公共 headers（含 API key）不发给 CDN
func buildJSONAPIVideoHeaders(play *JSONAPIPlayStage, variables map[string]string) map[string]string {
	if play == nil {
		return nil
	}
	headers := map[string]string{}
	if strings.TrimSpace(play.Referer) != "" {
		headers["Referer"] = substituteJSONAPITemplate(play.Referer, variables, escapeJSONAPIRaw)
	}
	for _, header := range parseJSONAPIHeaderLines(play.VideoHeaders) {
		value := substituteJSONAPITemplate(header.value, variables, escapeJSONAPIRaw)
		if strings.EqualFold(header.name, "referer") {
			headers["Referer"] = value
			continue
		}
		headers[header.name] = value
	}
	if len(headers) == 0 {
		return nil
	}
	return headers
}
