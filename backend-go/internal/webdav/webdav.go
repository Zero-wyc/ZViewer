// Package webdav 是 WebDAV 协议的极简客户端，只实现 PROPFIND 取单文件属性、
// PROPFIND Depth:1 列目录、带 Range 的 GET 取字节流、serverUrl+path 直链拼接
//
// 不引第三方 WebDAV 库：webdav-client 会对每段路径二次编码并默认校验证书，
// NAS 的自签名证书因此必然握手失败
//
// 上层靠 code 决定 HTTP 状态码、靠 message 直接展示给用户，两者都不能随意改
package webdav

import (
	"context"
	"crypto/tls"
	"encoding/xml"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/netutil"
	"zviewer/backend/internal/proxy"
)

// 错误码，上层据此映射 HTTP 状态码
const (
	CodeTimeout     = "TIMEOUT"
	CodeTLSFailed   = "TLS_FAILED"
	CodeAuthFailed  = "AUTH_FAILED"
	CodeNotFound    = "NOT_FOUND"
	CodeUnreachable = "UNREACHABLE"
)

const (
	statTimeout = 20 * time.Second
	listTimeout = 30 * time.Second
)

// Error 是可预期的 WebDAV 业务失败
type Error struct {
	Message string
	Code    string
}

// Error 实现 error
func (e *Error) Error() string { return e.Message }

func newError(message, code string) *Error { return &Error{Message: message, Code: code} }

// StatusForCode 把错误码映射为 HTTP 状态码，AUTH_FAILED 为 401、
// NOT_FOUND 为 404，其余回落 fallback
func StatusForCode(code string, fallback int) int {
	switch code {
	case CodeAuthFailed:
		return http.StatusUnauthorized
	case CodeNotFound:
		return http.StatusNotFound
	}
	return fallback
}

// Params 描述一次 WebDAV 访问
type Params struct {
	ServerURL string
	Path      string
	Username  string
	Password  string
}

// FileInfo 是 PROPFIND 单文件的结果
type FileInfo struct {
	Name         string
	Path         string
	Size         int64
	LastModified time.Time
}

// Entry 是目录列表里的一项
type Entry struct {
	Name         string
	Path         string
	Type         string // "file" | "directory"
	Size         *int64
	LastModified time.Time
}

// Stream 是一次已打开的字节流
type Stream struct {
	Body     io.ReadCloser
	FileSize int64
	Start    int64
	End      int64
	// ContentType 是上游 GET 响应的 Content-Type，可能为空
	//
	// 必须原样透传给下游，不能按扩展名重算
	ContentType string
	// Ranged 表示本次按 Range 语义输出，决定 206 与 Content-Range
	Ranged bool
}

// normalizeServerURL 去掉首尾空白与末尾斜杠
func normalizeServerURL(raw string) string {
	normalized := strings.TrimSpace(raw)
	for strings.HasSuffix(normalized, "/") {
		normalized = normalized[:len(normalized)-1]
	}
	return normalized
}

// serverPathPrefix 返回 serverURL 的 path 前缀（如 http://h/dav → /dav）
func serverPathPrefix(serverURL string) string {
	u, err := url.Parse(normalizeServerURL(serverURL))
	if err != nil {
		return ""
	}
	path := u.Path
	for strings.HasSuffix(path, "/") {
		path = path[:len(path)-1]
	}
	return path
}

// encodePathSegment 复刻 JS 的 encodeURIComponent，转义表实现在 netutil
func encodePathSegment(seg string) string {
	return netutil.EncodeURIComponent(seg)
}

// NormalizePath 补前导斜杠、按段解码再编码
//
// 先解码避免前端已编码的路径被二次编码（%20 → %2520），解码失败时按原样编码
// 不做字符修复：部分网盘的文件名本身就是 Latin-1 乱码形态，字符一变就 404
func NormalizePath(p string) string {
	normalized := strings.TrimSpace(p)
	if !strings.HasPrefix(normalized, "/") {
		normalized = "/" + normalized
	}
	segs := strings.Split(normalized, "/")
	for i, seg := range segs {
		if seg == "" {
			continue
		}
		if decoded, err := url.PathUnescape(seg); err == nil {
			segs[i] = encodePathSegment(decoded)
		} else {
			segs[i] = encodePathSegment(seg)
		}
	}
	return strings.Join(segs, "/")
}

// extractPathname 从 href 里取 pathname
//
// 不用 url.Parse：WHATWG 规范化会把路径里的非 ASCII 字符重新编码，造成二次编码
// 这里只要 scheme://host 之后、? 或 # 之前的原文
func extractPathname(href string) string {
	lower := strings.ToLower(href)
	idx := strings.Index(lower, "://")
	if idx < 0 {
		return href
	}
	rest := href[idx+3:]
	slash := strings.IndexByte(rest, '/')
	if slash < 0 {
		return "/"
	}
	pathname := rest[slash:]
	if end := strings.IndexAny(pathname, "?#"); end >= 0 {
		pathname = pathname[:end]
	}
	return pathname
}

// hrefToPath 把 DAV 返回的 href 转成相对 webdav 根的路径
//
// 例：href="/dav/folder1"，serverURL="http://host/dav" → "/folder1"
// 前端会把 path 回传，带前缀会变成 /dav/dav/folder1 而 404
func hrefToPath(href, serverURL string) string {
	if href == "" {
		return "/"
	}
	pathname := extractPathname(href)
	if decoded, err := url.PathUnescape(pathname); err == nil {
		pathname = decoded
	}
	prefix := serverPathPrefix(serverURL)
	if prefix != "" && prefix != "/" && strings.HasPrefix(pathname, prefix) {
		pathname = pathname[len(prefix):]
	}
	if !strings.HasPrefix(pathname, "/") {
		pathname = "/" + pathname
	}
	for len(pathname) > 1 && strings.HasSuffix(pathname, "/") {
		pathname = pathname[:len(pathname)-1]
	}
	return pathname
}

// Latin1RoundTrip 生成乱码修复的逆变换候选路径
//
// 旧数据存的是把服务器真名的 UTF-8 字节当 Latin-1 解码后的形态（如 ï¼\x81），
// 与服务器真名不匹配会 404；只有结果与原串不同且含 Latin-1 区字符时才值得重试
func Latin1RoundTrip(s string) (string, bool) {
	if s == "" {
		return "", false
	}
	// 取每个 UTF-8 字节当 Latin-1 码点
	latin := make([]rune, 0, len(s))
	for _, b := range []byte(s) {
		latin = append(latin, rune(b))
	}
	candidate := string(latin)
	if candidate == s {
		return "", false
	}
	hasHighByte := false
	for _, r := range candidate {
		if r >= 0x80 && r <= 0xFF {
			hasHighByte = true
			break
		}
	}
	if !hasHighByte {
		return "", false
	}
	return candidate, true
}

// DirectURL 拼接 serverUrl+path
//
// WebDAV 没有带签名的下载直链，所有访问都要 BasicAuth；本函数只是与 OpenList
// 直链模式保持接口一致，浏览器 <video> 直连会因缺少 Authorization 加载失败
func DirectURL(serverURL, path string) string {
	return normalizeServerURL(serverURL) + NormalizePath(path)
}

// multistatus 是 WebDAV 多状态响应的根元素
type multistatus struct {
	Responses []davResponse `xml:"response"`
}

type davResponse struct {
	Href      string      `xml:"href"`
	Propstats []davPropst `xml:"propstat"`
}

type davPropst struct {
	Prop davProp `xml:"prop"`
}

type davProp struct {
	ContentLength string `xml:"getcontentlength"`
	DisplayName   string `xml:"displayname"`
	LastModified  string `xml:"getlastmodified"`
	ResourceType  struct {
		Collection *struct{} `xml:"collection"`
	} `xml:"resourcetype"`
}

// insecureClient 放开证书校验，NAS 与大量自建服务器用自签名证书，
// 严格校验必然握手失败；影响面仅限本客户端的出站请求
var insecureClient = &http.Client{
	Transport: &http.Transport{
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: true}, //nolint:gosec
		MaxIdleConns:        64,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
		TLSHandshakeTimeout: 15 * time.Second,
		// 只覆盖到收到响应头；长流 body 传输不受限，半开连接/TLS 卡住不会无限挂起
		ResponseHeaderTimeout: 30 * time.Second,
		DialContext: (&net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
	},
	// 最多跟随 5 次重定向，与 net/http 默认一致
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("重定向次数过多")
		}
		return nil
	},
}

// classify 把底层错误包装成 WebDAV 业务错误
//
// 判定顺序：超时、TLS、连接错误、按文案匹配、默认
func classify(err error, rawURL string) *Error {
	var davErr *Error
	if errors.As(err, &davErr) {
		return davErr
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return newError("WebDAV 请求超时", CodeTimeout)
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return newError("WebDAV 请求超时", CodeTimeout)
	}
	var certErr *tls.CertificateVerificationError
	if errors.As(err, &certErr) {
		return newError("WebDAV HTTPS 证书验证失败（自签名证书或主机名不匹配）", CodeTLSFailed)
	}
	var recordErr tls.RecordHeaderError
	if errors.As(err, &recordErr) {
		return newError("WebDAV HTTPS 证书验证失败（自签名证书或主机名不匹配）", CodeTLSFailed)
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return newError("WebDAV 服务器不可达，请检查地址与端口", CodeUnreachable)
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return newError("WebDAV 服务器不可达，请检查地址与端口", CodeUnreachable)
	}
	msg := err.Error()
	lower := strings.ToLower(msg)
	if strings.Contains(lower, "certificate") || strings.Contains(lower, "tls") {
		return newError("WebDAV HTTPS 证书验证失败（自签名证书或主机名不匹配）", CodeTLSFailed)
	}
	if strings.Contains(lower, "timeout") {
		return newError("WebDAV 请求超时", CodeTimeout)
	}
	_ = rawURL
	return newError(msg, CodeUnreachable)
}

// statusError 把非 2xx 响应映射成业务错误
func statusError(status int) *Error {
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return newError("WebDAV 认证/权限失败，请检查用户名和密码（部分服务器仅支持 Digest 认证或对 Basic 认证限制写入源）", CodeAuthFailed)
	case status == http.StatusNotFound:
		return newError("文件不存在或路径错误", CodeNotFound)
	}
	return newError("WebDAV 请求失败（HTTP "+strconv.Itoa(status)+"）", CodeUnreachable)
}

// request 发起一次 WebDAV 请求并设置 Basic Auth
func request(ctx context.Context, params Params, method, targetPath, depth, body string) (*http.Response, error) {
	base := normalizeServerURL(params.ServerURL)
	full := base + NormalizePath(targetPath)
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, full, reader)
	if err != nil {
		return nil, newError("WebDAV 请求地址无效: "+err.Error(), CodeUnreachable)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/xml; charset=utf-8")
	}
	if depth != "" {
		req.Header.Set("Depth", depth)
	}
	// 有凭证才发 Basic Auth，匿名服务器带空 Authorization 会被拒
	if params.Username != "" || params.Password != "" {
		req.SetBasicAuth(params.Username, params.Password)
	}
	resp, err := insecureClient.Do(req)
	if err != nil {
		return nil, classify(err, full)
	}
	return resp, nil
}

const propfindAllBody = `<?xml version="1.0" encoding="utf-8"?>` +
	`<d:propfind xmlns:d="DAV:"><d:prop>` +
	`<d:resourcetype/><d:creationdate/><d:getlastmodified/><d:getcontentlength/>` +
	`</d:prop></d:propfind>`

// parseMultiStatus 解析 207 响应体
func parseMultiStatus(resp *http.Response) (*multistatus, error) {
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, classify(err, resp.Request.URL.String())
	}
	var ms multistatus
	if err := xml.Unmarshal(raw, &ms); err != nil {
		return nil, newError("WebDAV 响应格式异常: "+err.Error(), CodeUnreachable)
	}
	return &ms, nil
}

// mergeProps 合并多个 propstat 的属性，后者覆盖前者
//
// allprop 响应常带一个 200 propstat 加一个 404 propstat，只看第一个会漏字段
func mergeProps(resp davResponse) davProp {
	var merged davProp
	for _, ps := range resp.Propstats {
		if ps.Prop.ContentLength != "" {
			merged.ContentLength = ps.Prop.ContentLength
		}
		if ps.Prop.DisplayName != "" {
			merged.DisplayName = ps.Prop.DisplayName
		}
		if ps.Prop.LastModified != "" {
			merged.LastModified = ps.Prop.LastModified
		}
		if ps.Prop.ResourceType.Collection != nil {
			merged.ResourceType.Collection = ps.Prop.ResourceType.Collection
		}
	}
	return merged
}

// Stat 读取单个文件或目录的属性（PROPFIND Depth:0）
func Stat(ctx context.Context, params Params) (*FileInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, statTimeout)
	defer cancel()

	info, err := statOnce(ctx, params, params.Path)
	if err == nil {
		return info, nil
	}
	// 影片表里旧版乱码形态的 path 与服务器真名不匹配会 404，用逆变换候选路径重试一次
	if fallback, ok := Latin1RoundTrip(params.Path); ok {
		if retried, retryErr := statOnce(ctx, params, fallback); retryErr == nil {
			return retried, nil
		}
	}
	return nil, err
}

func statOnce(ctx context.Context, params Params, targetPath string) (*FileInfo, error) {
	// 空 body 即 allprop
	resp, err := request(ctx, params, "PROPFIND", targetPath, "0", "")
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		resp.Body.Close()
		return nil, statusError(resp.StatusCode)
	}
	ms, err := parseMultiStatus(resp)
	if err != nil {
		return nil, err
	}
	if len(ms.Responses) == 0 {
		return nil, newError("文件不存在或路径错误", CodeNotFound)
	}
	props := mergeProps(ms.Responses[0])
	size := int64(0)
	if props.ContentLength != "" {
		size, _ = strconv.ParseInt(strings.TrimSpace(props.ContentLength), 10, 64)
	}
	name := strings.TrimSpace(props.DisplayName)
	if name == "" {
		parts := strings.Split(targetPath, "/")
		for i := len(parts) - 1; i >= 0; i-- {
			if parts[i] != "" {
				name = parts[i]
				break
			}
		}
	}
	var lastModified time.Time
	if props.LastModified != "" {
		if t, err := http.ParseTime(props.LastModified); err == nil {
			lastModified = t
		}
	}
	return &FileInfo{Name: name, Path: targetPath, Size: size, LastModified: lastModified}, nil
}

// ListDir 列出目录内容（PROPFIND Depth:1，不含被请求目录自身）
func ListDir(ctx context.Context, params Params, targetPath string) ([]Entry, error) {
	ctx, cancel := context.WithTimeout(ctx, listTimeout)
	defer cancel()

	listPath := targetPath
	if listPath == "" {
		// 不能对 params.Path 取父目录：mount.path 是目录且不带尾斜杠，
		// 取父目录会让挂载根目录设置失效，永远列到服务器根
		listPath = params.Path
	}
	if listPath == "" {
		listPath = "/"
	}

	resp, err := request(ctx, params, "PROPFIND", listPath, "1", propfindAllBody)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		resp.Body.Close()
		return nil, statusError(resp.StatusCode)
	}
	ms, err := parseMultiStatus(resp)
	if err != nil {
		return nil, err
	}

	selfEncoded := NormalizePath(listPath)
	self, decodeErr := url.PathUnescape(selfEncoded)
	if decodeErr != nil {
		self = listPath
	}
	self = strings.TrimSuffix(self, "/")
	if self == "" {
		self = "/"
	}

	entries := make([]Entry, 0, len(ms.Responses))
	for _, r := range ms.Responses {
		entryPath := hrefToPath(r.Href, params.ServerURL)
		trimmed := strings.TrimSuffix(entryPath, "/")
		if trimmed == "" {
			trimmed = "/"
		}
		if trimmed == self || trimmed == self+"/" || entryPath == self {
			continue
		}
		props := mergeProps(r)
		entry := Entry{
			Name: lastSegment(entryPath),
			Path: entryPath,
			Type: "file",
		}
		if props.ResourceType.Collection != nil {
			entry.Type = "directory"
		}
		// 目录也给 size，缺 getcontentlength 时填 0，前端排序与展示依赖该字段
		size := int64(0)
		if props.ContentLength != "" {
			if parsed, err := strconv.ParseInt(strings.TrimSpace(props.ContentLength), 10, 64); err == nil {
				size = parsed
			}
		}
		entry.Size = &size
		if props.LastModified != "" {
			if t, err := http.ParseTime(props.LastModified); err == nil {
				entry.LastModified = t
			}
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// lastSegment 取路径最后一段，返回服务器真名，不做字符修复
func lastSegment(p string) string {
	trimmed := strings.TrimSuffix(p, "/")
	idx := strings.LastIndex(trimmed, "/")
	if idx < 0 {
		return trimmed
	}
	return trimmed[idx+1:]
}

// OpenRangeStream 按已知 fileSize 打开精确分片
//
// 播放路径用 OpenStream，本函数留给已拿到 fileSize、需按解析结果严格截断的调用方
func OpenRangeStream(ctx context.Context, params Params, rangeHeader string, cache *StatCache) (*Stream, error) {
	info, err := statCached(ctx, params, cache)
	if err != nil {
		return nil, err
	}
	fileSize := info.Size
	streamPath := info.Path
	if streamPath == "" {
		streamPath = params.Path
	}

	var parsed *proxy.Range
	if strings.TrimSpace(rangeHeader) != "" && fileSize > 0 {
		// 非法 Range 不报 416，退化成全量 GET
		if r, err := proxy.ParseRangeHeader(rangeHeader, fileSize, proxy.MaxRangeChunkBytes); err == nil {
			parsed = r
		}
	}
	if parsed == nil {
		body, contentType, err := openGET(ctx, params, streamPath, "")
		if err != nil {
			return nil, err
		}
		return &Stream{
			Body:        body,
			FileSize:    fileSize,
			Start:       0,
			End:         fileSize - 1,
			Ranged:      false,
			ContentType: contentType,
		}, nil
	}
	body, contentType, err := openGET(ctx, params, streamPath, "bytes="+
		strconv.FormatInt(parsed.Start, 10)+"-"+strconv.FormatInt(parsed.End, 10))
	if err != nil {
		return nil, err
	}
	return &Stream{
		Body:        body,
		FileSize:    fileSize,
		Start:       parsed.Start,
		End:         parsed.End,
		Ranged:      true,
		ContentType: contentType,
	}, nil
}

// OpenReadStream 直接打开整文件 GET 流，不先 PROPFIND
//
// 字幕这类整份读进内存的调用方不需要 fileSize；播放路径用 OpenStream
func OpenReadStream(ctx context.Context, params Params) (io.ReadCloser, string, error) {
	return openGET(ctx, params, params.Path, "")
}

// openGET 发起 GET 可带 Range，返回响应体与上游 Content-Type
//
// 上游 4xx 一律转成业务错误：416 表示 fileSize 陈旧，调用方下一轮会重新 stat
func openGET(ctx context.Context, params Params, targetPath, rangeHeader string) (io.ReadCloser, string, error) {
	base := normalizeServerURL(params.ServerURL)
	full := base + NormalizePath(targetPath)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, full, nil)
	if err != nil {
		return nil, "", newError("WebDAV 请求地址无效: "+err.Error(), CodeUnreachable)
	}
	if rangeHeader != "" {
		req.Header.Set("Range", rangeHeader)
	}
	if params.Username != "" || params.Password != "" {
		req.SetBasicAuth(params.Username, params.Password)
	}
	resp, err := insecureClient.Do(req)
	if err != nil {
		return nil, "", classify(err, full)
	}
	if resp.StatusCode >= 400 {
		resp.Body.Close()
		return nil, "", statusError(resp.StatusCode)
	}
	return resp.Body, resp.Header.Get("Content-Type"), nil
}

// StatCache 是文件属性的 30s 缓存
//
// 播放与 seek 期间会产生大量 Range 请求，每次 PROPFIND 取 fileSize 多一次上游往返
// 文件大小在播放期间不变，被替换时最多 30s 后自愈
type StatCache struct {
	mu      sync.Mutex
	entries map[string]statEntry
	ttl     time.Duration
	max     int
}

type statEntry struct {
	info *FileInfo
	at   time.Time
}

// NewStatCache 构造属性缓存，ttl=30s，上限 200 条
func NewStatCache() *StatCache {
	return &StatCache{entries: make(map[string]statEntry), ttl: 30 * time.Second, max: 200}
}

// Clear 清空全部属性缓存，挂载地址/凭证变更后调用
func (c *StatCache) Clear() {
	c.mu.Lock()
	c.entries = make(map[string]statEntry)
	c.mu.Unlock()
}

func statKey(p Params) string {
	return p.ServerURL + "|" + p.Username + "|" + p.Path
}

// StatCached 是 statCached 的对外入口，供需要 fileSize 的调用方复用 /resolve 预热的结果
func StatCached(ctx context.Context, params Params, cache *StatCache) (*FileInfo, error) {
	return statCached(ctx, params, cache)
}

func statCached(ctx context.Context, params Params, cache *StatCache) (*FileInfo, error) {
	if cache != nil {
		key := statKey(params)
		cache.mu.Lock()
		if e, ok := cache.entries[key]; ok && time.Since(e.at) < cache.ttl {
			cache.mu.Unlock()
			return e.info, nil
		}
		cache.mu.Unlock()
	}
	info, err := Stat(ctx, params)
	if err != nil {
		return nil, err
	}
	if cache != nil {
		cache.mu.Lock()
		if len(cache.entries) >= cache.max {
			for k, v := range cache.entries {
				if time.Since(v.at) >= cache.ttl {
					delete(cache.entries, k)
				}
			}
			if len(cache.entries) >= cache.max {
				cache.entries = make(map[string]statEntry)
			}
		}
		cache.entries[statKey(params)] = statEntry{info: info, at: time.Now()}
		cache.mu.Unlock()
	}
	return info, nil
}

// DirCache 是目录列表的 60s 缓存，按 mountId+path
type DirCache struct {
	mu      sync.Mutex
	entries map[string]dirEntry
	ttl     time.Duration
	max     int
}

type dirEntry struct {
	list []Entry
	at   time.Time
}

// NewDirCache 构造目录缓存，ttl=60s，上限 300 条
func NewDirCache() *DirCache {
	return &DirCache{entries: make(map[string]dirEntry), ttl: time.Minute, max: 300}
}

// Clear 清空全部目录缓存，挂载地址/凭证变更后调用
func (c *DirCache) Clear() {
	c.mu.Lock()
	c.entries = make(map[string]dirEntry)
	c.mu.Unlock()
}

// ListDirCached 优先读缓存，未命中时回源
func ListDirCached(ctx context.Context, params Params, mountID int64, targetPath string, cache *DirCache) ([]Entry, error) {
	key := strconv.FormatInt(mountID, 10) + ":" + targetPath
	if targetPath == "" {
		key = strconv.FormatInt(mountID, 10) + ":" + params.Path
	}
	if cache != nil {
		cache.mu.Lock()
		if e, ok := cache.entries[key]; ok && time.Since(e.at) < cache.ttl {
			cache.mu.Unlock()
			return e.list, nil
		}
		cache.mu.Unlock()
	}
	list, err := ListDir(ctx, params, targetPath)
	if err != nil {
		return nil, err
	}
	if cache != nil {
		cache.mu.Lock()
		if len(cache.entries) >= cache.max {
			for k, v := range cache.entries {
				if time.Since(v.at) >= cache.ttl {
					delete(cache.entries, k)
				}
			}
			if len(cache.entries) >= cache.max {
				cache.entries = make(map[string]dirEntry)
			}
		}
		cache.entries[key] = dirEntry{list: list, at: time.Now()}
		cache.mu.Unlock()
	}
	return list, nil
}
