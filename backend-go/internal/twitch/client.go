// Package twitch 解析 Twitch 直播间的播放地址。
//
// Twitch 没有公开的取流接口：官方 Helix API 只给频道/直播元数据，拿不到
// m3u8 地址。真正可用的链路是网页端自己在用的两条：
//
//  1. GQL（gql.twitch.tv）取 PlaybackAccessToken，得到 value + signature；
//  2. 拼 usher.ttvnw.net/api/channel/hls/{login}.m3u8，由它返回主清单。
//
// 这两步都是网页内部接口，不是稳定契约：Client-Id 与 persisted query hash
// 都可能变。所以这里把它们做成可覆盖的字段，失效时给出可读错误，而不是
// 让上层看到「加载失败」。
package twitch

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/netproxy"
)

// defaultClientID 是 Twitch 网页版使用的公开 Client-Id。
//
// 它不是密钥，只是标识调用方；GQL 的匿名查询靠它工作。可用环境变量
// TWITCH_CLIENT_ID 覆盖——将来这个值被轮换时不必重新发版。
const defaultClientID = "kimne78kx3ncx6brgo4mv6wki5h1ko"

// gqlEndpoint 是 Twitch 的 GraphQL 入口。
const gqlEndpoint = "https://gql.twitch.tv/gql"

// requestTimeout 是单次 GQL / 清单请求上限。
const requestTimeout = 12 * time.Second

// Client 是 Twitch 上游客户端。
//
// Transport 必须走 netproxy：桌面端由 Explorer 拉起，环境里没有 HTTP_PROXY，
// 而用户开着系统代理时浏览器能访问 Twitch、后端直连会超时（见 netproxy 包说明）。
type Client struct {
	http     *http.Client
	clientID string

	// 解析结果短 TTL 缓存，见 cache.go
	cacheMu   sync.Mutex
	liveCache map[string]liveCacheEntry
	vodCache  map[string]vodCacheEntry
}

// New 构造客户端。clientID 为空时用默认网页版 id，可用环境变量覆盖。
func New() *Client {
	clientID := strings.TrimSpace(os.Getenv("TWITCH_CLIENT_ID"))
	if clientID == "" {
		clientID = defaultClientID
	}
	// GQL 走域前置：*.twitch.tv 的 SNI 在国内被阻断，只换 DNS 没用，
	// 必须把 TLS 的 SNI 换成持有 *.twitch.tv 证书的伪装域名。usher 与
	// 视频分片不在规则内，仍按系统代理 / 直连走。
	transport := netproxy.NewFrontingTransport(netproxy.TwitchFrontingRules(), nil)
	return &Client{
		http:      &http.Client{Transport: transport},
		clientID:  clientID,
		liveCache: make(map[string]liveCacheEntry),
		vodCache:  make(map[string]vodCacheEntry),
	}
}

// SetTransport 供测试注入（把请求打到 httptest）。
func (c *Client) SetTransport(rt http.RoundTripper) {
	c.http.Transport = rt
}

// gqlRequest 是一条 GQL 查询。
//
// 优先用 persisted query（operationName + sha256Hash）：查询体由 Twitch
// 服务端保存，我们只送 hash，省带宽也少一处会过期的文本。
type gqlRequest struct {
	OperationName string         `json:"operationName,omitempty"`
	Variables     map[string]any `json:"variables,omitempty"`
	Extensions    *gqlExtensions `json:"extensions,omitempty"`
	Query         string         `json:"query,omitempty"`
}

type gqlExtensions struct {
	PersistedQuery struct {
		Version    int    `json:"version"`
		Sha256Hash string `json:"sha256Hash"`
	} `json:"persistedQuery"`
}

// gqlEnvelope 是单条响应外壳。Twitch 的 GraphQL 允许部分成功：
// data 有值的同时 errors 也可能非空。
type gqlEnvelope struct {
	Data   json.RawMessage `json:"data"`
	Errors []struct {
		Message string `json:"message"`
	} `json:"errors"`
}

// gqlResult 是批量查询里单条的结果。
type gqlResult struct {
	Data json.RawMessage
	// Error 非空表示这一条失败；同一批里其它条仍可成功。
	Error string
}

// gqlRetryAttempts 是单批 GQL 请求的最大尝试次数。
//
// 实测（2026-12，域前置 → Fastly 边缘）：复用同一条长连接时，同一批查询
// 约 20~30% 会返回 {"errors":[{"message":"service error"}]}；而**每次新建
// 连接都是 10/10 成功**（对比测试：keep-alive 8/10、7/10，新建连接 10/10）。
// 也就是说查询本身没问题，是复用的连接被边缘判废了。
//
// 这在录播链路上被放大：解析一条录播要连打"录播信息 + 取流令牌"两条查询，
// 单条 20% 的失败率会让整体失败率接近四成，表现就是"录播大多时候播不了"。
// 所以遇到这类可重试错误必须丢掉连接池、换新连接重试。
const gqlRetryAttempts = 3

// gqlRetryBudget 是整批请求（含重试）的总时长上限。
//
// 单次请求仍受 requestTimeout(12s) 约束；总预算比它大，但远小于前端
// 20s 的解析超时，保证重试不会把一次播放拖成"一直转圈"。
const gqlRetryBudget = 18 * time.Second

// doGQLBatch 执行一批查询，逐条返回结果，不因单条失败而整体失败。
//
// 合并请求（频道信息 + 取流令牌、录播信息 + 令牌）必须容忍部分失败：
// 频道未开播时令牌那条会报错，但频道信息仍要读得出来，否则连「未开播」
// 这个结论都给不出来。
func (c *Client) doGQLBatch(ctx context.Context, requests []gqlRequest) ([]gqlResult, error) {
	payload, err := json.Marshal(requests)
	if err != nil {
		return nil, fmt.Errorf("序列化 GQL 请求失败: %w", err)
	}
	deadlineCtx, cancelBudget := context.WithTimeout(ctx, gqlRetryBudget)
	defer cancelBudget()

	var lastErr error
	for attempt := 1; attempt <= gqlRetryAttempts; attempt++ {
		if attempt > 1 {
			// 关键：丢弃连接池里的空闲连接，下一次请求会重新握手，
			// 换到一条健康的边缘路由（见上面 gqlRetryAttempts 的实测说明）
			c.http.CloseIdleConnections()
		}
		results, retryable, err := c.doGQLOnce(deadlineCtx, payload, len(requests))
		if err == nil {
			// 批量结果里"每一条都失败且都是临时错误"等价于整批失败：
			// doGQL 会因为任意一条 error 直接报错，所以这里必须重试，
			// 不能把带错误的结果原样交出去
			if allTransientErrors(results) {
				lastErr = newResolveError("Twitch 接口返回错误: "+results[0].Error, "TWITCH_GQL_ERROR")
				if ctx.Err() != nil {
					return nil, lastErr
				}
				continue
			}
			return results, nil
		}
		lastErr = err
		// 调用方主动取消（观众关页面/请求超时）时不再重试
		if !retryable || ctx.Err() != nil {
			return nil, err
		}
	}
	return nil, lastErr
}

// doGQLOnce 发一次 GQL 批量请求，并判断失败是否值得换连接重试。
func (c *Client) doGQLOnce(ctx context.Context, payload []byte, want int) ([]gqlResult, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, gqlEndpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, false, fmt.Errorf("构造 GQL 请求失败: %w", err)
	}
	req.Header.Set("Client-Id", c.clientID)
	req.Header.Set("Content-Type", "application/json")

	res, err := c.http.Do(req)
	if err != nil {
		// 这里最常见的就是「网络不可达」：直连 Twitch 会超时，
		// 必须让用户知道是出口问题而不是频道问题。
		// 连接被重置/EOF/超时同样可能是"长连接被判废"，值得换连接再试。
		return nil, true, fmt.Errorf("连接 Twitch 失败（请检查服务器出站网络或系统代理）: %w", err)
	}
	defer res.Body.Close()

	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return nil, true, fmt.Errorf("读取 GQL 响应失败: %w", err)
	}
	if res.StatusCode != http.StatusOK {
		// 5xx / 429 是上游临时问题，可重试；4xx 是请求本身有问题，重试无意义
		retryable := res.StatusCode >= 500 || res.StatusCode == http.StatusTooManyRequests
		return nil, retryable, fmt.Errorf("Twitch GQL 返回 HTTP %d", res.StatusCode)
	}

	var envelopes []gqlEnvelope
	if err := json.Unmarshal(body, &envelopes); err != nil {
		return nil, true, fmt.Errorf("解析 GQL 响应失败: %w", err)
	}
	if len(envelopes) != want {
		return nil, true, fmt.Errorf("GQL 响应条数不符：期望 %d，实际 %d", want, len(envelopes))
	}

	out := make([]gqlResult, len(envelopes))
	transient := 0
	for i, env := range envelopes {
		if len(env.Errors) > 0 {
			out[i] = gqlResult{Error: env.Errors[0].Message}
			if isTransientGQLError(env.Errors[0].Message) {
				transient++
			}
			continue
		}
		out[i] = gqlResult{Data: env.Data}
	}
	// 只有"全部失败且都是临时错误"才整批重试；部分成功说明请求本身有效，
	// 交给 doGQL 按条处理（例如未开播时令牌那条失败是预期结果）
	retryable := transient > 0 && transient == len(envelopes)
	return out, retryable, nil
}

// allTransientErrors 判断一批结果是否"每一条都失败且都是临时错误"。
//
// 只有这种情况才值得换连接重试整批：任意一条成功说明请求本身有效，
// 失败的那些是业务结果（例如主播未开播时取流令牌必然失败），
// 重试只会浪费一次往返。
func allTransientErrors(results []gqlResult) bool {
	if len(results) == 0 {
		return false
	}
	for _, r := range results {
		if r.Error == "" || !isTransientGQLError(r.Error) {
			return false
		}
	}
	return true
}

// isTransientGQLError 判断 Twitch 返回的错误是否属于"换条连接就好"的那类。
// Twitch 的 GQL 不区分限流、边缘异常与后端抖动，统一回 service error；
// 这类错误在新建连接后几乎必然消失。而 "Cannot query field ..." 之类的
// 查询错误重试多少次都一样，必须排除，否则只是白等三倍时间。
func isTransientGQLError(message string) bool {
	m := strings.ToLower(strings.TrimSpace(message))
	if m == "" {
		return false
	}
	for _, needle := range []string{"service error", "internal server error", "service unavailable", "timeout", "try again", "temporarily"} {
		if strings.Contains(m, needle) {
			return true
		}
	}
	return false
}

// doGQL 执行一批查询，返回与入参等长的 data 数组；任一条失败即整体失败。
func (c *Client) doGQL(ctx context.Context, requests []gqlRequest) ([]json.RawMessage, error) {
	results, err := c.doGQLBatch(ctx, requests)
	if err != nil {
		return nil, err
	}
	out := make([]json.RawMessage, len(results))
	for i, r := range results {
		if r.Error != "" {
			return nil, newResolveError("Twitch 接口返回错误: "+r.Error, "TWITCH_GQL_ERROR")
		}
		out[i] = r.Data
	}
	return out, nil
}
