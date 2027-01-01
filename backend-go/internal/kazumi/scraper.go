package kazumi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/antchfx/htmlquery"
	"github.com/antchfx/xpath"
	"golang.org/x/net/html"

	"zviewer/backend/internal/anisubs"
	"zviewer/backend/internal/webfetch"
)

// Kazumi 的 HTML 抓取与 XPath 解析层
//
// 用 x/net/html 建树后交给 antchfx/xpath 查询，省掉旧实现里序列化成 XML 的步骤
// 解析宽松、XPath 1.0，规则用到的语法与原实现等价

const defaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

// htmlAccept 是抓页面用的 Accept 头
const htmlAccept = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"

// requestErrorSuffix 拼在错误文案尾部，形如 ` (错误)`
func requestErrorSuffix(result *webfetch.Result) string {
	if result == nil || result.Error == "" {
		return ""
	}
	return " (" + result.Error + ")"
}

// fetchHTML 抓取页面文本
func fetchHTML(ctx context.Context, rawURL, userAgent, referer string) (string, error) {
	headers := map[string]string{
		"User-Agent": firstNonEmpty(userAgent, defaultUserAgent),
		"Accept":     htmlAccept,
	}
	if referer != "" {
		headers["Referer"] = referer
	}
	result := webfetch.Fetch(ctx, rawURL, webfetch.Options{Headers: headers})
	if !result.OK {
		return "", fmt.Errorf("请求失败 [%d]: %s%s", result.Status, rawURL, requestErrorSuffix(result))
	}
	return result.Body, nil
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// errCaptchaRequired 表示响应命中规则 antiCrawlerConfig 的验证页特征
var errCaptchaRequired = errors.New("站点要求人机验证")

// detectCaptchaChallenge 复刻上游 detectsCaptchaChallenge
//
// CaptchaDetectType：1 xpath、2 文本包含、3 正则（忽略大小写、点匹配换行）。
// 检测值为空时回落到验证码图片/按钮选择器
func detectCaptchaChallenge(markup string, config *AntiCrawlerConfig) bool {
	if config == nil || !config.Enabled || markup == "" {
		return false
	}
	value := strings.TrimSpace(config.CaptchaDetectValue)
	if value != "" {
		switch config.CaptchaDetectType {
		case 2:
			return strings.Contains(markup, value)
		case 3:
			re, err := regexp.Compile("(?is)" + value)
			return err == nil && re.MatchString(markup)
		default:
			document, err := parseHTMLDocument(markup)
			if err != nil {
				return false
			}
			return len(document.selectXPath(nil, value)) > 0
		}
	}
	for _, selector := range []string{config.CaptchaImage, config.CaptchaButton} {
		selector = strings.TrimSpace(selector)
		if selector == "" {
			continue
		}
		document, err := parseHTMLDocument(markup)
		if err != nil {
			return false
		}
		if len(document.selectXPath(nil, selector)) > 0 {
			return true
		}
	}
	return false
}

// fetchRuleHTML 按 Kazumi 规则抓取页面：带规则 UA/Referer，并在响应命中验证页特征时报错
//
// method 为空按 GET；body 非空时按给定 contentType 发送（usePost 的表单搜索）
func fetchRuleHTML(ctx context.Context, rawURL string, rule *Rule, referer, method, contentType, body string) (string, error) {
	headers := map[string]string{
		"User-Agent": firstNonEmpty(rule.UserAgent, defaultUserAgent),
		"Accept":     htmlAccept,
	}
	if referer != "" {
		headers["Referer"] = referer
	}
	result := webfetch.Fetch(ctx, rawURL, webfetch.Options{
		Headers:     headers,
		Method:      method,
		Body:        body,
		ContentType: contentType,
	})
	if result.Body != "" && detectCaptchaChallenge(result.Body, rule.AntiCrawlerConfig) {
		return "", fmt.Errorf("%w：「%s」返回了人机验证页面，服务器无法自动通过，请在浏览器完成验证后重试", errCaptchaRequired, rule.Name)
	}
	if !result.OK {
		return "", fmt.Errorf("请求失败 [%d]: %s%s", result.Status, rawURL, requestErrorSuffix(result))
	}
	return result.Body, nil
}

// XPath

// xpathDoc 是一份已解析的 HTML 文档
type xpathDoc struct {
	root *html.Node
}

// parseHTMLDocument 用 x/net/html 解析页面，标签残缺也能出树
func parseHTMLDocument(markup string) (*xpathDoc, error) {
	node, err := htmlquery.Parse(strings.NewReader(markup))
	if err != nil {
		return nil, err
	}
	return &xpathDoc{root: node}, nil
}

// xpathCache 复用已编译的表达式
//
// 同一条表达式会对每行结果重复求值，表达式来自规则文件，数量有界
var xpathCache sync.Map // map[string]*xpath.Expr

// compileXPath 编译表达式；失败返回 nil，调用方按没有匹配处理
func compileXPath(expression string) *xpath.Expr {
	if cached, ok := xpathCache.Load(expression); ok {
		compiled, _ := cached.(*xpath.Expr)
		return compiled
	}
	compiled, err := xpath.Compile(expression)
	if err != nil {
		// 表达式来自社区规则，非法只影响这一条
		xpathCache.Store(expression, (*xpath.Expr)(nil))
		return nil
	}
	xpathCache.Store(expression, compiled)
	return compiled
}

// xvalue 是一次 XPath 求值结果：要么是节点，要么是标量（字符串/数字/布尔）
type xvalue struct {
	node   *html.Node
	scalar string
}

// text 取节点的 textContent，标量取字符串形式
func (v xvalue) text() string {
	if v.node != nil {
		return strings.TrimSpace(textContent(v.node))
	}
	return strings.TrimSpace(v.scalar)
}

// attr 取属性值；属性不存在或值为空串时返回 false，对齐 `getAttribute(x) || undefined`
func (v xvalue) attr(name string) (string, bool) {
	if v.node == nil || v.node.Type != html.ElementNode {
		return "", false
	}
	for _, attribute := range v.node.Attr {
		if attribute.Key == name {
			return attribute.Val, attribute.Val != ""
		}
	}
	return "", false
}

// textContent 复刻 DOM 的 textContent：拼接后代文本节点，注释与处理指令不计入
//
// 只有选中的节点本身是注释时才返回注释内容；弄错会让带注释的片名多出几个字
func textContent(node *html.Node) string {
	if node.Type == html.TextNode || node.Type == html.CommentNode {
		return node.Data
	}
	var builder strings.Builder
	for child := node.FirstChild; child != nil; child = child.NextSibling {
		switch child.Type {
		case html.TextNode:
			builder.WriteString(child.Data)
		case html.ElementNode:
			builder.WriteString(textContent(child))
		}
	}
	return builder.String()
}

// selectXPath 在 scope 子树里求值表达式
//
// 与浏览器的解析行为一致；
// ezdmw 的 chapterResult 正是这种写法，落到上下文节点上求值会得出不同结果
//
// 要先改写成 `.//x`，语义是当前子树
// Go 里把 navigator 的根落在 scope 上即可等价
func (d *xpathDoc) selectXPath(scope *html.Node, expression string) []xvalue {
	trimmed := strings.TrimSpace(expression)
	if trimmed == "" {
		return nil
	}
	compiled := compileXPath(trimmed)
	if compiled == nil {
		return nil
	}
	target := scope
	if target == nil {
		target = d.root
	}
	if strings.HasPrefix(trimmed, "/") && !strings.HasPrefix(trimmed, "//") {
		target = d.root
	}
	return flattenXPathValue(compiled.Evaluate(htmlquery.CreateXPathNavigator(target)))
}

// flattenXPathValue 把求值结果摊平成一串 xvalue
func flattenXPathValue(value any) []xvalue {
	switch v := value.(type) {
	case *xpath.NodeIterator:
		values := make([]xvalue, 0, 8)
		for v.MoveNext() {
			navigator := v.Current()
			// 属性轴取不到 html.Node，按标量处理，textContent 语义等价
			if navigator.NodeType() == xpath.AttributeNode {
				values = append(values, xvalue{scalar: navigator.Value()})
				continue
			}
			if node, ok := navigator.(*htmlquery.NodeNavigator); ok {
				values = append(values, xvalue{node: node.Current()})
			}
		}
		return values
	case string:
		return []xvalue{{scalar: v}}
	case float64:
		return []xvalue{{scalar: formatNumber(v)}}
	case bool:
		if v {
			return []xvalue{{scalar: "true"}}
		}
		return []xvalue{{scalar: "false"}}
	}
	return nil
}

// formatNumber 复刻 JS 的数字转字符串：1 得 "1"，1.5 得 "1.5"
func formatNumber(value float64) string {
	return strconv.FormatFloat(value, 'f', -1, 64)
}

// schemePattern 判断是否已是绝对地址，与 anisubs 的同名正则一致
var schemePattern = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*:`)

// normalizeEpisodeURL 对齐上游 episode_url.dart 的 normalizeEpisodeUrl
//
// 相对路径（含裸 id）按 baseURL 补全，同站地址的协议统一到 baseURL 声明的协议，
// 去掉 path 尾斜杠（根路径保留）与默认端口。幂等
//
// 与 WHATWG URL.toString() 的差别只在序列化：它会编码非 ASCII
// 补成 `/`、去掉默认端口，Go 的 url.String() 都不做，所以自己拼一遍，否则两侧 id 不同
func normalizeEpisodeURL(baseURL, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}

	base := parseHTTPURL(strings.TrimSpace(baseURL))
	resolved := parseHTTPURL(trimmed)
	if resolved == nil && base != nil {
		if reference, err := url.Parse(trimmed); err == nil {
			resolved = parseHTTPURL(base.ResolveReference(reference).String())
		}
	}
	if resolved == nil {
		// 解析不出主机名时原样返回
		return trimmed
	}

	if base != nil && resolved.Scheme != base.Scheme && sameHostPort(resolved, base) {
		resolved.Scheme = base.Scheme
	}

	path := resolved.Path
	for len(path) > 1 && strings.HasSuffix(path, "/") {
		path = strings.TrimSuffix(path, "/")
	}
	resolved.Path = path
	if resolved.RawPath != "" {
		rawPath := resolved.RawPath
		for len(rawPath) > 1 && strings.HasSuffix(rawPath, "/") {
			rawPath = strings.TrimSuffix(rawPath, "/")
		}
		resolved.RawPath = rawPath
	}

	return serializeURL(resolved)
}

// parseHTTPURL 解析 http/https 绝对地址；不满足时返回 nil
func parseHTTPURL(raw string) *url.URL {
	parsed, err := url.Parse(raw)
	if err != nil {
		return nil
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil
	}
	if parsed.Host == "" {
		return nil
	}
	parsed.Scheme = scheme
	return parsed
}

// sameHostPort 判断主机与显式端口是否相同
//
// 用 u.Port() 而非有效端口：WHATWG 解析会丢掉默认端口，`http://a.com` 与 `https://a.com`
// 的 port 都是空串；按有效端口比 80 与 443 会漏掉同站换协议这一支
func sameHostPort(left, right *url.URL) bool {
	return strings.EqualFold(left.Hostname(), right.Hostname()) && left.Port() == right.Port()
}

// queryEscapeExtra 是 WHATWG query 编码集合里需要转义的 ASCII
//
// 语法要求 " # < > 与空格必须编码；' 只对特殊协议编码，这里一并编码，规则里的查询值极少带单引号
const queryEscapeExtra = " \"#<>'"

// serializeURL 按 WHATWG URL.toString() 的可见规则拼字符串
func serializeURL(target *url.URL) string {
	if target.Scheme == "" || target.Host == "" {
		return target.String()
	}
	var builder strings.Builder
	builder.WriteString(strings.ToLower(target.Scheme))
	builder.WriteString("://")
	builder.WriteString(strings.ToLower(target.Hostname()))
	port := target.Port()
	if port != "" && !isDefaultPort(target.Scheme, port) {
		builder.WriteString(":")
		builder.WriteString(port)
	}
	path := target.EscapedPath()
	if path == "" {
		path = "/"
	}
	builder.WriteString(path)
	if target.RawQuery != "" {
		builder.WriteString("?")
		builder.WriteString(escapeQuery(target.RawQuery))
	}
	if target.Fragment != "" {
		builder.WriteString("#")
		builder.WriteString(target.EscapedFragment())
	}
	return builder.String()
}

func isDefaultPort(scheme, port string) bool {
	scheme = strings.ToLower(scheme)
	return (scheme == "http" && port == "80") || (scheme == "https" && port == "443")
}

// escapeQuery 把查询串里需要编码的字符转成 %XX（已编码的 % 保持原样）
func escapeQuery(raw string) string {
	var builder strings.Builder
	builder.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		switch {
		case c == '%':
			// 保留已有的百分号编码，不再编成 %25
			builder.WriteByte(c)
		case c > 0x7e || c < 0x21 || strings.IndexByte(queryEscapeExtra, c) >= 0:
			builder.WriteString("%")
			builder.WriteString(strings.ToUpper(fmt.Sprintf("%02x", c)))
		default:
			builder.WriteByte(c)
		}
	}
	return builder.String()
}

// absoluteURL 把相对地址补成绝对地址，对应 anisubs 的 toAbsoluteUrl
func absoluteURL(rawURL, baseURL string) string {
	if rawURL == "" {
		return rawURL
	}
	if schemePattern.MatchString(rawURL) {
		return rawURL
	}
	base, err := url.Parse(baseURL)
	if err != nil {
		return rawURL
	}
	reference, err := url.Parse(rawURL)
	if err != nil {
		return rawURL
	}
	return serializeURL(base.ResolveReference(reference))
}

// originOf 取 origin，对应 anisubs 的 resolveBaseUrl
func originOf(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return rawURL
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host)
}

// mediaURLFromQuery 从跳板地址的 query 里提取真实媒体地址
//
// 不少站的解码器跳板（giriGiriLove 的 addons/aplyer/atom.php）把真实地址 percent-encoded
// 放进 url/data/vkey 之类的参数，直接认出来可以省掉一次页面抓取
func mediaURLFromQuery(jumpURL, base string) (*resolvedVideo, bool) {
	parsed, err := url.Parse(jumpURL)
	if err != nil {
		return nil, false
	}
	for _, value := range parsed.Query() {
		if len(value) == 0 {
			continue
		}
		candidate := strings.TrimSpace(value[0])
		// 参数可能单层与双层编码（%25xx）混用，各试一次
		for _, decoded := range []string{
			candidate,
			firstNonEmpty(decodeQueryOnce(candidate), candidate),
		} {
			format := anisubs.DetectMediaFormat(decoded)
			if format == anisubs.FormatUnknown {
				continue
			}
			return &resolvedVideo{URL: absoluteURL(decoded, base), Format: string(format)}, true
		}
	}
	return nil, false
}

// decodeQueryOnce 解一层 percent-encoding；失败返回空串
func decodeQueryOnce(value string) string {
	decoded, err := url.QueryUnescape(value)
	if err != nil {
		return ""
	}
	return decoded
}

// mediaURLPatterns 是页面里看起来像视频地址的正则，按优先级尝试
//
// 全部带 (?i)，JS 侧是 /gi；`[^"'\s]` 不能收引号，否则会把整段 JS 当成 URL
var mediaURLPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(https?://[^"'\s]+?\.m3u8[^"'\s]*)`),
	regexp.MustCompile(`(?i)(https?://[^"'\s]+?\.mp4[^"'\s]*)`),
	regexp.MustCompile(`(?i)(https?://[^"'\s]+?\.flv[^"'\s]*)`),
	regexp.MustCompile(`(?i)["'](https?://[^"'\s]+?/[^"'\s]*?(?:\.m3u8|\.mp4|\.flv)[^"'\s]*)["']`),
}

// bootstrapPattern 匹配 HHJX 一类播放器内联的引导参数
var bootstrapPattern = regexp.MustCompile(`(?i)window\.__HHJX_BOOTSTRAP__\s*=\s*(\{[^<]+\})\s*;`)

// playerAaaaPattern 匹配苹果 CMS 播放页内嵌的 player_aaaa 配置
var playerAaaaPattern = regexp.MustCompile(`(?is)player_aaaa\s*=\s*(\{.*?\})\s*</script>`)

// iframeSrcPattern 取第一个 iframe 的 src
var iframeSrcPattern = regexp.MustCompile(`(?i)<iframe[^>]+src=["']([^"']+)["']`)

// playerConfigPatterns 匹配 DPlayer 一类播放器配置里的 url 字段
var playerConfigPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)["']url["']\s*[:=]\s*["'](https?://[^"']+)["']`),
	regexp.MustCompile(`(?i)video\s*:\s*\{[^}]*url\s*:\s*["'](https?://[^"']+)["']`),
	regexp.MustCompile(`(?i)player\([^{]*\{[^}]*url\s*:\s*["'](https?://[^"']+)["']`),
}

// jsUnescapePattern 匹配 JS unescape 认识的两种转义：`%uXXXX` 与 `%XX`
// 不少苹果 CMS 站（7sefun/LMM 等）的 encrypt=2 地址是 base64 解出的百分号编码
// （`%68%74%74%70...`），只认 `%uXXXX` 会原样放行，缺 http:// 前缀后判为无效
var jsUnescapePattern = regexp.MustCompile(`%u([0-9A-Fa-f]{4})|%([0-9A-Fa-f]{2})`)

// findMediaURL 在页面里找第一个可用的视频地址
func findMediaURL(markup string) string {
	for _, pattern := range mediaURLPatterns {
		if match := pattern.FindStringSubmatch(markup); match != nil && len(match) > 1 {
			return match[1]
		}
	}
	return ""
}

// resolveBootstrapPlayer 解析 HHJX 一类在页面里公开引导参数的播放器
//
// 返回空串表示不是这种播放器或解析不出；youku 那一类要浏览器环境的 CNA/JSONP，静态拿不到
func resolveBootstrapPlayer(ctx context.Context, playerURL, markup, userAgent string) string {
	match := bootstrapPattern.FindStringSubmatch(markup)
	if match == nil || len(match) < 2 {
		return ""
	}
	var bootstrap map[string]any
	if err := json.Unmarshal([]byte(match[1]), &bootstrap); err != nil {
		return ""
	}
	rawURL, ok := bootstrap["url"].(string)
	if !ok {
		return ""
	}
	if _, ok := bootstrap["t"].(float64); !ok {
		return ""
	}
	key, ok := bootstrap["key"].(string)
	if !ok {
		return ""
	}

	// `new URL('/api/parse', playerUrl).href`：换掉 path，保留 origin
	origin := originOf(playerURL)
	endpoint := origin + "/api/parse"

	payload := map[string]any{"url": rawURL, "t": bootstrap["t"], "key": key}
	if act, ok := bootstrap["act"].(float64); ok && act == 99 {
		payload["act"] = 99
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return ""
	}

	result := webfetch.Fetch(ctx, endpoint, webfetch.Options{
		Method:      "POST",
		Body:        string(body),
		ContentType: "application/json",
		Timeout:     20 * time.Second,
		Headers: map[string]string{
			"User-Agent": firstNonEmpty(userAgent, defaultUserAgent),
			"Referer":    playerURL,
			"Origin":     origin,
			"Accept":     "application/json, text/plain, */*",
		},
	})
	if !result.OK {
		return ""
	}
	var response struct {
		Code any `json:"code"`
		URL  any `json:"url"`
		Ext  any `json:"ext"`
	}
	if err := json.Unmarshal([]byte(result.Body), &response); err != nil {
		return ""
	}
	code, ok := response.Code.(float64)
	if !ok || code != 200 {
		return ""
	}
	resolvedURL, ok := response.URL.(string)
	if !ok {
		return ""
	}
	if ext, ok := response.Ext.(string); ok && ext == "youku" {
		return ""
	}
	return resolvedURL
}

// resolveIframeVideoURL 递归解析 iframe 里的播放器，最多 3 层
func resolveIframeVideoURL(ctx context.Context, iframeURL, referer, userAgent string, depth int) string {
	if depth > 2 {
		return ""
	}
	markup, err := fetchHTML(ctx, iframeURL, userAgent, referer)
	if err != nil {
		return ""
	}

	if direct := findMediaURL(markup); direct != "" {
		return absoluteURL(direct, iframeURL)
	}
	if bootstrap := resolveBootstrapPlayer(ctx, iframeURL, markup, userAgent); bootstrap != "" {
		return absoluteURL(bootstrap, iframeURL)
	}
	match := iframeSrcPattern.FindStringSubmatch(markup)
	if match == nil || len(match) < 2 {
		return ""
	}
	nested := absoluteURL(match[1], iframeURL)
	return resolveIframeVideoURL(ctx, nested, iframeURL, userAgent, depth+1)
}

// decodeJSUnescape 按 JS `unescape` 语义还原转义
//
// `%uXXXX` 转码点，`%XX` 转 Latin-1 单字节，其余原样保留。走字节流：%XX 按原始字节保留，
// 避免 UTF-8 百分号编码序列被破坏，%uXXXX 按 rune 写回；非法 hex 保持原样
func decodeJSUnescape(value string) string {
	matches := jsUnescapePattern.FindAllStringSubmatchIndex(value, -1)
	if matches == nil {
		return value
	}
	out := make([]byte, 0, len(value))
	cursor := 0
	for _, m := range matches {
		out = append(out, value[cursor:m[0]]...)
		cursor = m[1]
		hex := value[m[0]+1 : m[1]]
		if m[2] >= 0 {
			hex = value[m[0]+2 : m[1]]
		}
		code, err := strconv.ParseUint(hex, 16, 32)
		if err != nil {
			out = append(out, value[m[0]:m[1]]...)
			continue
		}
		if m[2] >= 0 {
			// %uXXXX 是 unicode 码点
			out = utf8.AppendRune(out, rune(code))
			continue
		}
		// %XX 是 Latin-1 单字节
		out = append(out, byte(code))
	}
	out = append(out, value[cursor:]...)
	return string(out)
}

// resolvePlayerAaaa 解析苹果 CMS 播放页内嵌的 player_aaaa 配置
//
// encrypt：0 明文（由外层正则覆盖），1 base64，2 unescape(base64)；3 是各站私有变体，
// 要它自己的播放器 JS 才能还原，留给后续回退链
func resolvePlayerAaaa(markup string) string {
	match := playerAaaaPattern.FindStringSubmatch(markup)
	if match == nil || len(match) < 2 {
		return ""
	}
	var config map[string]any
	// 页面里的 JSON 常把 / 转义成 \/，JS 侧同样先替换再解析
	raw := strings.ReplaceAll(match[1], `\/`, "/")
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return ""
	}
	rawURL, ok := config["url"].(string)
	if !ok {
		return ""
	}
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	encrypt := float64(0)
	if value, ok := config["encrypt"].(float64); ok {
		encrypt = value
	}

	// 百分号编码（%68%74... / %2F）会破坏 base64 解码，先按 JS unescape 语义归一；
	// 明文 https:// 不含 % 不受影响
	unescaped := decodeJSUnescape(rawURL)
	if looksLikeMediaHTTP(unescaped) {
		return unescaped
	}

	// Buffer.from 对非法 base64 尽力解码，这里对 padding 不齐的输入补齐后再试一次
	tryBase64 := func(value string) []byte {
		decoded, err := base64.StdEncoding.DecodeString(value)
		if err == nil {
			return decoded
		}
		if rest := len(value) % 4; rest == 2 || rest == 3 {
			if padded, err := base64.StdEncoding.DecodeString(value + strings.Repeat("=", 4-rest)); err == nil {
				return padded
			}
		}
		return nil
	}

	switch encrypt {
	case 1:
		// 1 是 base64；部分站直接存 percent-encoded 原文，上面已处理
		text := string(tryBase64(unescaped))
		if looksLikeMediaHTTP(text) {
			return text
		}
	case 2:
		// 2 是 unescape(base64)；个别站（mgnacg）存 URL-encoded 的 base64，
		// unescape 归一后才能解出真字节
		if text := string(tryBase64(unescaped)); looksLikeMediaHTTP(decodeJSUnescape(text)) {
			return decodeJSUnescape(text)
		}
		if text := string(tryBase64(rawURL)); looksLikeMediaHTTP(decodeJSUnescape(text)) {
			return decodeJSUnescape(text)
		}
	}
	return ""
}

// looksLikeMediaHTTP 判断解出的地址是不是可直接取用的 http(s) 媒体/播放地址
func looksLikeMediaHTTP(value string) bool {
	return strings.HasPrefix(value, "http://") || strings.HasPrefix(value, "https://")
}

// resolvedVideo 是播放地址解析结果
type resolvedVideo struct {
	URL    string
	Format string
}

// resolveVideoURL 解析剧集页面的真实视频地址
//
// 回退链：直接正则匹配、player_aaaa 配置、播放器配置 url 字段、iframe 嵌套递归
func resolveVideoURL(ctx context.Context, episodeURL string, rule *Rule) (*resolvedVideo, error) {
	return resolveVideoURLDepth(ctx, episodeURL, rule, 0)
}

// playPageRedirectDepth 是允许跟随的播放器跳板页层数
//
// 不少 CMS 站的 player_aaaa 解出的是自家播放器跳板（7sefun 到 lmm85.com/play/...，
// moonci 到 next.xifanacg.com/...），跳板页里才是 m3u8；再深一层要私有播放器 JS 的 token，
// 跟了也解不出，所以限两层
const playPageRedirectDepth = 2

func resolveVideoURLDepth(ctx context.Context, episodeURL string, rule *Rule, depth int) (*resolvedVideo, error) {
	// 剧集地址本身就是跳板（giriGiriLove 直接下发 atom.php?url=...mp4），真实地址在它的 query 里
	if decoded, ok := mediaURLFromQuery(episodeURL, originOf(episodeURL)); ok {
		return decoded, nil
	}

	markup, err := fetchHTML(ctx, episodeURL, rule.UserAgent, firstNonEmpty(rule.Referer, rule.BaseURL))
	if err != nil {
		return nil, err
	}

	base := originOf(episodeURL)
	resolve := func(rawURL string) *resolvedVideo {
		absolute := absoluteURL(rawURL, base)
		return &resolvedVideo{URL: absolute, Format: string(anisubs.DetectMediaFormat(absolute))}
	}

	// 命中地址若不是媒体文件而是跳板播放页，递归再解析一层
	follow := func(rawURL string) *resolvedVideo {
		resolved := resolve(rawURL)
		if resolved.Format != string(anisubs.FormatUnknown) || depth >= playPageRedirectDepth {
			return resolved
		}
		// 跳板地址的 query 常直接带着真实地址（giriGiriLove 的 atom.php?url=https%3A%2F%2F...01.mp4），
		// 不必再抓一遍页面
		if nested, ok := mediaURLFromQuery(resolved.URL, base); ok {
			return nested
		}
		parsed, err := resolveVideoURLDepth(ctx, resolved.URL, rule, depth+1)
		if err != nil || parsed == nil {
			return resolved
		}
		return parsed
	}

	if direct := findMediaURL(markup); direct != "" {
		return follow(direct), nil
	}
	if aaaa := resolvePlayerAaaa(markup); aaaa != "" {
		return follow(aaaa), nil
	}
	for _, pattern := range playerConfigPatterns {
		if match := pattern.FindStringSubmatch(markup); match != nil && len(match) > 1 {
			return follow(match[1]), nil
		}
	}

	if match := iframeSrcPattern.FindStringSubmatch(markup); match != nil && len(match) > 1 {
		iframeURL := absoluteURL(match[1], base)
		userAgent := rule.UserAgent
		if userAgent == "" {
			userAgent = defaultUserAgent
		}
		// iframe 抓取失败时忽略，不影响整体结论
		if nested := resolveIframeVideoURL(ctx, iframeURL, episodeURL, userAgent, 0); nested != "" {
			return &resolvedVideo{
				URL:    nested,
				Format: string(anisubs.DetectMediaFormat(nested)),
			}, nil
		}
	}
	return nil, nil
}

// errEmptyEpisodeURL 表示请求里没带剧集页地址
var errEmptyEpisodeURL = errors.New("缺少剧集页面地址")
