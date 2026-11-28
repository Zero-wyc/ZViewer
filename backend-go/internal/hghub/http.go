package hghub

// hg.http 的传输层。
//
// 插件引擎本身没有网络能力，所有请求都从这里出去——限速、Cookie 罐、重定向
// 策略集中在一处，插件无法绕过。一期实现：每插件一个 Cookie 罐（内存）、
// 手动/自动重定向、响应体上限、字符集解码。缓存（cache）与自动重试（retry）
// 先不做：影视源的接口绝大多数不可缓存，这两项属于优化，不影响协议闭环。

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"time"

	"golang.org/x/net/html/charset"
)

const (
	// defaultFetchTimeoutMs / maxFetchTimeoutMs 对齐 HPP 04 §2.1。
	defaultFetchTimeoutMs = 15000
	maxFetchTimeoutMs     = 30000
	// defaultMaxBytes / maxMaxBytes 是响应体上限。
	defaultMaxBytes = 2 << 20
	maxMaxBytes     = 8 << 20
	// defaultUserAgent 是未指定 UA 时使用的值。
	defaultUserAgent = "ZViewer-HPP/1.0 (+https://github.com/minireel/hghub)"
)

// fetchRequest 是一次 hg.http.fetch 的参数（已归一）。
type fetchRequest struct {
	URL          string
	Method       string
	Headers      map[string]string
	Body         []byte
	ResponseType string
	Charset      string
	TimeoutMs    int
	MaxBytes     int64
	ManualRedir  bool
	AllowHTTP    bool
}

// fetchResult 是响应（非 2xx 也走这里，由插件自己判断）。
type fetchResult struct {
	Status     int
	URL        string
	Headers    map[string]string
	SetCookies []string
	Body       []byte
	ContentTyp string
}

// httpClient 是「一个插件一个」的 HTTP 客户端。
type httpClient struct {
	client *http.Client
	jar    *cookiejar.Jar
}

// newHTTPClient 构造带 Cookie 罐的客户端。
func newHTTPClient() *httpClient {
	jar, _ := cookiejar.New(nil)
	return &httpClient{
		jar: jar,
		client: &http.Client{
			Jar: jar,
			// 超时由每次请求的 context 控制，这里只兜底，避免连接泄漏。
			Timeout: 60 * time.Second,
		},
	}
}

// do 执行一次请求。返回的 error 一律是 *Error（带协议错误码）。
func (c *httpClient) do(ctx context.Context, req fetchRequest) (*fetchResult, error) {
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodGet
	}
	if err := validateFetchURL(req.URL, req.AllowHTTP); err != nil {
		return nil, err
	}

	timeout := req.TimeoutMs
	if timeout <= 0 {
		timeout = defaultFetchTimeoutMs
	}
	if timeout > maxFetchTimeoutMs {
		timeout = maxFetchTimeoutMs
	}
	maxBytes := req.MaxBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxBytes
	}
	if maxBytes > maxMaxBytes {
		maxBytes = maxMaxBytes
	}

	reqCtx, cancel := context.WithTimeout(ctx, time.Duration(timeout)*time.Millisecond)
	defer cancel()

	var bodyReader io.Reader
	if len(req.Body) > 0 {
		bodyReader = bytes.NewReader(req.Body)
	}
	httpReq, err := http.NewRequestWithContext(reqCtx, method, req.URL, bodyReader)
	if err != nil {
		return nil, newError(CodeInvalidArgument, "请求地址不合法："+err.Error())
	}

	hasUA := false
	for key, value := range req.Headers {
		if strings.EqualFold(key, "Host") || strings.EqualFold(key, "Content-Length") {
			continue
		}
		if strings.EqualFold(key, "User-Agent") {
			hasUA = true
		}
		httpReq.Header.Set(key, value)
	}
	if !hasUA {
		httpReq.Header.Set("User-Agent", defaultUserAgent)
	}

	// 复制一份客户端再用：CheckRedirect 是客户端级状态，并发调用里就地改会让
	// 两个插件的重定向策略互相污染。
	client := *c.client
	if req.ManualRedir {
		// manual：不跟随，3xx 原样返回（HPP 04 §2.3）。
		client.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}
	resp, err := client.Do(httpReq)

	if err != nil {
		return nil, mapTransportError(err)
	}
	defer resp.Body.Close()

	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if readErr != nil {
		return nil, mapTransportError(readErr)
	}
	if int64(len(raw)) > maxBytes {
		return nil, newError(CodeUpstreamError, fmt.Sprintf("响应体超过 %d 字节上限", maxBytes))
	}

	headers := make(map[string]string, len(resp.Header))
	for key, values := range resp.Header {
		headers[strings.ToLower(key)] = strings.Join(values, ", ")
	}

	return &fetchResult{
		Status:     resp.StatusCode,
		URL:        resp.Request.URL.String(),
		Headers:    headers,
		SetCookies: resp.Header.Values("Set-Cookie"),
		Body:       raw,
		ContentTyp: resp.Header.Get("Content-Type"),
	}, nil
}

// decodeText 按响应声明的字符集解码（缺省 UTF-8）。
//
// 上游大量使用 GBK，插件没法自己做（goja 没有 TextDecoder 的 legacy 支持），
// 放进传输层统一处理。
func (r *fetchResult) decodeText(explicit string) string {
	if len(r.Body) == 0 {
		return ""
	}
	if explicit == "" {
		encoding, _, _ := charset.DetermineEncoding(r.Body, r.ContentTyp)
		decoded, err := encoding.NewDecoder().Bytes(r.Body)
		if err != nil {
			return string(r.Body)
		}
		return string(decoded)
	}
	encoding, _ := charset.Lookup(explicit)
	if encoding == nil {
		return string(r.Body)
	}
	decoded, err := encoding.NewDecoder().Bytes(r.Body)
	if err != nil {
		return string(r.Body)
	}
	return string(decoded)
}

// validateFetchURL 检查地址合法性：只收 http(s)，默认只允许 https。
func validateFetchURL(raw string, allowHTTP bool) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return newError(CodeInvalidArgument, "请求地址为空")
	}
	if len(trimmed) > 8<<10 {
		return newError(CodeInvalidArgument, "请求地址过长")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return newError(CodeInvalidArgument, "请求地址不合法")
	}
	switch parsed.Scheme {
	case "https":
		return nil
	case "http":
		if allowHTTP {
			return nil
		}
		return newError(CodeInvalidArgument, "插件未声明 allowInsecureHttp，不能使用 http 地址")
	default:
		return newError(CodeInvalidArgument, "只支持 http(s) 地址")
	}
}

// mapTransportError 把 net/http 的错误映射成协议错误码。
func mapTransportError(err error) *Error {
	if err == nil {
		return newError(CodeInternal, "未知网络错误")
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return newError(CodeTimeout, "请求超时")
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return newError(CodeTimeout, "请求超时")
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Timeout() {
		return newError(CodeTimeout, "请求超时")
	}
	return &Error{Code: CodeNetwork, Message: "网络请求失败：" + err.Error(), Retryable: true}
}
