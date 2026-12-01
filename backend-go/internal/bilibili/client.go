package bilibili

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	// defaultUserAgent 各请求链路共用同一串 UA
	defaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

	// maxRetries 含首次在内的总尝试次数
	maxRetries = 3

	// requestTimeout 是单次请求上限
	//
	// B站 偶发 TCP 连着但不回数据的挂起，必须用硬超时打断，否则前端一直停在选 CDN
	requestTimeout = 10 * time.Second

	// anonSessionTTL 是匿名会话 Cookie 的复用时长
	anonSessionTTL = 30 * time.Minute
)

// BizError 是 B站 业务码非 0 的错误
//
// 消息格式固定为 B站 API 业务错误 [code] message: url，上层用 strings.Contains
// 匹配 [-404]、[-101] 等子串分流提示，改格式会让这些分支静默失效
type BizError struct {
	Code    int
	Message string
	URL     string
}

func (e *BizError) Error() string {
	return fmt.Sprintf("B站 API 业务错误 [%d] %s: %s", e.Code, e.Message, e.URL)
}

// Envelope 是 B站 API 的统一响应外壳
//
// UGC 接口把载荷放 data，PGC 接口（season、pgc playurl）放顶层 result，两者都要保留
type Envelope struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	TTL     int             `json:"ttl"`
	Result  json.RawMessage `json:"result"`
	Data    json.RawMessage `json:"data"`
}

// DecodeData 把 Envelope.Data 解成具体结构
func DecodeData[T any](env *Envelope) (T, error) {
	var out T
	if len(env.Data) == 0 || string(env.Data) == "null" {
		return out, nil
	}
	if err := json.Unmarshal(env.Data, &out); err != nil {
		return out, fmt.Errorf("解析 B站 响应失败: %w", err)
	}
	return out, nil
}

// FetchOptions 控制单次请求的 Cookie 与业务码处理
type FetchOptions struct {
	// Cookie 为空时复用匿名会话 Cookie
	Cookie string
	// IgnoreBizCode 跳过业务码检查，用于业务失败但 data 仍有效的接口
	// （典型：匿名 nav 返回 -101 仍下发 wbi_img）
	IgnoreBizCode bool
	// ExtraHeaders 覆盖默认请求头
	ExtraHeaders map[string]string
}

// Client 是 B站 API 客户端
//
// 做成类型而非包级全局，以便测试替换 Transport，也为多出口实例留出空间
type Client struct {
	http *http.Client

	mu           sync.Mutex
	anonCookie   string
	anonWarmedAt time.Time
	anonWarming  chan struct{}
}

// NewClient 构造客户端
func NewClient() *Client {
	return &Client{
		http: &http.Client{
			// 不设 client.Timeout，超时由每次请求的 context 控制
			Transport: http.DefaultTransport.(*http.Transport).Clone(),
		},
	}
}

// SetTransport 供测试注入（例如全部打到 httptest）
func (c *Client) SetTransport(rt http.RoundTripper) {
	c.http.Transport = rt
}

// anonCookieSnapshot 读当前匿名 Cookie
func (c *Client) anonCookieSnapshot() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.anonCookie
}

// mergeAnonCookie 把新拿到的 Cookie 片段并入匿名 Cookie
func (c *Client) mergeAnonCookie(parts string) {
	if parts == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.anonCookie == "" {
		c.anonCookie = parts
	} else {
		c.anonCookie += "; " + parts
	}
}

// EnsureAnonymousSession 预热匿名会话
//
// 无 Cookie 的请求易触发 412 风控，一次解析要打 3 个以上接口、每次退避 1~2s。
// 预热时用一次 spi 请求取回 buvid3/buvid4 存进匿名 Cookie，后续匿名请求自动携带
//
// 失败静默：匿名无 Cookie 仍可解析，只是风控概率略升
func (c *Client) EnsureAnonymousSession(ctx context.Context) {
	c.mu.Lock()
	if time.Since(c.anonWarmedAt) < anonSessionTTL {
		c.mu.Unlock()
		return
	}
	if ch := c.anonWarming; ch != nil {
		// 已有预热在进行，等它结束，避免并发解析时重复打接口
		c.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
		}
		return
	}
	done := make(chan struct{})
	c.anonWarming = done
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		c.anonWarming = nil
		// 无论成败都记录时间，失败后的 30 分钟内不再重复预热
		c.anonWarmedAt = time.Now()
		c.mu.Unlock()
		close(done)
	}()

	// nav 匿名返回 -101 且不下发 Set-Cookie，改用 spi 预热，b_3/b_4 即 buvid3/buvid4
	env, err := c.Fetch(ctx, "https://api.bilibili.com/x/frontend/finger/spi", FetchOptions{})
	if err != nil {
		log.Printf("[bilibili] 匿名会话预热失败（忽略）: %v", err)
		return
	}
	var spi struct {
		B3 string `json:"b_3"`
		B4 string `json:"b_4"`
	}
	if _, err := DecodeDataInto(env, &spi); err != nil {
		return
	}
	var parts []string
	if spi.B3 != "" {
		parts = append(parts, "buvid3="+spi.B3)
	}
	if spi.B4 != "" {
		parts = append(parts, "buvid4="+spi.B4)
	}
	c.mergeAnonCookie(strings.Join(parts, "; "))
}

// DecodeDataInto 把 Envelope.Data 解进调用方提供的指针
func DecodeDataInto(env *Envelope, dst any) (bool, error) {
	if env == nil || len(env.Data) == 0 || string(env.Data) == "null" {
		return false, nil
	}
	if err := json.Unmarshal(env.Data, dst); err != nil {
		return false, fmt.Errorf("解析 B站 响应失败: %w", err)
	}
	return true, nil
}

// Fetch 发起一次带重试的 B站 API 请求
//
// 重试三类失败：412 风控、网络与超时、响应非 JSON（出错时 B站 会返回 HTML 页）
// 业务码非 0 直接返回 BizError 不重试，属于权限或参数问题
func (c *Client) Fetch(ctx context.Context, url string, opts FetchOptions) (*Envelope, error) {
	effectiveCookie := opts.Cookie
	if effectiveCookie == "" {
		effectiveCookie = c.anonCookieSnapshot()
	}

	var lastErr error
	for attempt := 0; attempt < maxRetries; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		env, retry, err := c.fetchOnce(ctx, url, opts, effectiveCookie)
		if err == nil {
			return env, nil
		}
		lastErr = err

		// 外部取消（客户端断开）不重试
		if ctx.Err() != nil {
			return nil, err
		}
		if !retry {
			return nil, err
		}
		if attempt < maxRetries-1 {
			select {
			case <-time.After(randomBackoff()):
			case <-ctx.Done():
				return nil, lastErr
			}
			// 重试时重新取匿名 Cookie，期间可能已被其他请求填好
			if opts.Cookie == "" {
				effectiveCookie = c.anonCookieSnapshot()
			}
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("B站 API 请求失败: %s", url)
	}
	return nil, lastErr
}

// fetchOnce 执行单次请求，返回结果、是否值得重试、错误
func (c *Client) fetchOnce(
	parent context.Context,
	url string,
	opts FetchOptions,
	cookie string,
) (*Envelope, bool, error) {
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Referer", "https://www.bilibili.com")
	req.Header.Set("Origin", "https://www.bilibili.com")
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	for k, v := range opts.ExtraHeaders {
		req.Header.Set(k, v)
	}

	resp, err := c.http.Do(req)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) && parent.Err() == nil {
			return nil, true, fmt.Errorf("B站 API 请求超时 (%dms): %s", requestTimeout.Milliseconds(), url)
		}
		return nil, true, err
	}
	defer resp.Body.Close()

	// 只在未传 Cookie 时收集 Set-Cookie 供匿名请求复用，登录态不写入匿名 Cookie
	if opts.Cookie == "" {
		if joined := parseSetCookies(resp.Header); joined != "" {
			c.mergeAnonCookie(joined)
		}
	}

	if resp.StatusCode == http.StatusPreconditionFailed { // 412 风控
		return nil, true, fmt.Errorf("B站 API 返回 412 风控拦截: %s", url)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, false, fmt.Errorf("B站 API 请求失败 [%d] %s: %s", resp.StatusCode, http.StatusText(resp.StatusCode), url)
	}

	var env Envelope
	dec := json.NewDecoder(resp.Body)
	if err := dec.Decode(&env); err != nil {
		// 接口失效或风控时 B站 返回 HTML 页，JSON 解析必然失败
		return nil, true, fmt.Errorf("B站 接口返回异常响应（非 JSON）: %s", url)
	}

	if env.Code != 0 && !opts.IgnoreBizCode {
		return nil, false, &BizError{Code: env.Code, Message: env.Message, URL: url}
	}
	return &env, false, nil
}

// FetchRaw 发起返回非 JSON 载荷的请求（弹幕 XML、字幕 JSON 文件），返回解压后的响应体与状态码
//
// 这些地址不套 B站 API 外壳，且无条件回 Content-Encoding: deflate，即便请求里写的是
// Accept-Encoding: identity。Go 的 Transport 只自动解 gzip，裸 deflate 必须自己处理，
// 否则读到的是二进制乱码，表现为弹幕接口成功但列表为空，且不报错
func (c *Client) FetchRaw(ctx context.Context, url string, opts FetchOptions) ([]byte, int, error) {
	effectiveCookie := opts.Cookie
	if effectiveCookie == "" {
		effectiveCookie = c.anonCookieSnapshot()
	}

	var lastErr error
	for attempt := 0; attempt < maxRetries; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		body, status, retry, err := c.fetchRawOnce(ctx, url, opts, effectiveCookie)
		if err == nil {
			return body, status, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			return nil, status, err
		}
		if !retry {
			return nil, status, err
		}
		if attempt < maxRetries-1 {
			select {
			case <-time.After(randomBackoff()):
			case <-ctx.Done():
				return nil, status, lastErr
			}
			if opts.Cookie == "" {
				effectiveCookie = c.anonCookieSnapshot()
			}
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("B站 请求失败: %s", url)
	}
	return nil, 0, lastErr
}

func (c *Client) fetchRawOnce(
	parent context.Context,
	url string,
	opts FetchOptions,
	cookie string,
) ([]byte, int, bool, error) {
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, 0, false, err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Referer", "https://www.bilibili.com")
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	for k, v := range opts.ExtraHeaders {
		req.Header.Set(k, v)
	}

	resp, err := c.http.Do(req)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) && parent.Err() == nil {
			return nil, 0, true, fmt.Errorf("B站 请求超时 (%dms): %s", requestTimeout.Milliseconds(), url)
		}
		return nil, 0, true, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusPreconditionFailed {
		return nil, resp.StatusCode, true, fmt.Errorf("B站 请求返回 412 风控拦截: %s", url)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// 非 2xx 交给调用方决定文案，弹幕接口的报错文案含状态码
		return nil, resp.StatusCode, false, &StatusError{Code: resp.StatusCode, URL: url}
	}

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, resp.StatusCode, true, err
	}
	body, err := decodeBody(raw, resp.Header.Get("Content-Encoding"))
	if err != nil {
		return nil, resp.StatusCode, true, fmt.Errorf("解压 B站 响应失败 (%s): %w", url, err)
	}
	return body, resp.StatusCode, false, nil
}

// StatusError 是非 2xx 响应
type StatusError struct {
	Code int
	URL  string
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("B站 请求失败 [%d]: %s", e.Code, e.URL)
}

// decodeBody 按 Content-Encoding 解压响应体
//
// deflate 先按裸流解：B站 发的是无 zlib 头的裸流，用 zlib.NewReader 会报
// incorrect header check；裸流解失败再退回 zlib
func decodeBody(raw []byte, encoding string) ([]byte, error) {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "", "identity":
		return raw, nil
	case "gzip", "x-gzip":
		zr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		defer zr.Close()
		return io.ReadAll(zr)
	case "deflate":
		if out, err := io.ReadAll(flate.NewReader(bytes.NewReader(raw))); err == nil {
			return out, nil
		}
		zr, err := zlib.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		defer zr.Close()
		return io.ReadAll(zr)
	default:
		// br 等未支持的编码原样返回，由调用方按内容判断
		return raw, nil
	}
}

// parseSetCookies 把响应头里的 Set-Cookie 汇总成 k=v; k2=v2 形式
func parseSetCookies(h http.Header) string {
	values := h.Values("Set-Cookie")
	if len(values) == 0 {
		return ""
	}
	parts := make([]string, 0, len(values))
	for _, raw := range values {
		// 只取 name=value，丢弃 Path、Domain、Expires 等属性
		pair := raw
		if idx := strings.IndexByte(pair, ';'); idx >= 0 {
			pair = pair[:idx]
		}
		pair = strings.TrimSpace(pair)
		if strings.Contains(pair, "=") {
			parts = append(parts, pair)
		}
	}
	return strings.Join(parts, "; ")
}

// randomBackoff 返回 1~2s 的随机退避
func randomBackoff() time.Duration {
	return time.Second + time.Duration(rand.IntN(1000))*time.Millisecond
}
