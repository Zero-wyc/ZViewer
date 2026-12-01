package anime

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"zviewer/backend/internal/netproxy"
)

// 动漫源的外部取数：RSS 订阅与第三方 HTTP 源
//
// GET、跟随重定向、UTF-8 文本，30 秒超时；上游挂住而不设上限会一直占着 goroutine

// fetchTimeout 是单次上游请求的上限
const fetchTimeout = 30 * time.Second

// httpClient 是包级客户端，单测用它注入假 transport
//
// 默认 transport 走 netproxy：第三方动漫源大半在墙外，直连会被 RST，用户开系统代理时浏览器是通的
var httpClient = netproxy.NewClient(0)

// fetchResponse 是一次上游响应
type fetchResponse struct {
	Status int
	Body   []byte
}

// httpGet 发起 GET 请求并读全响应体
//
// 非 2xx 不返回 error，由调用方按各自文案抛「[status]: url」
func httpGet(ctx context.Context, target string, headers map[string]string) (*fetchResponse, error) {
	reqCtx, cancel := context.WithTimeout(ctx, fetchTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	return &fetchResponse{Status: resp.StatusCode, Body: body}, nil
}

// getJSON 取 JSON 并解码到 out
func getJSON(ctx context.Context, target string, headers map[string]string, out any) error {
	resp, err := httpGet(ctx, target, headers)
	if err != nil {
		return err
	}
	return json.Unmarshal(resp.Body, out)
}
