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
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, gqlEndpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("构造 GQL 请求失败: %w", err)
	}
	req.Header.Set("Client-Id", c.clientID)
	req.Header.Set("Content-Type", "application/json")

	res, err := c.http.Do(req)
	if err != nil {
		// 这里最常见的就是「网络不可达」：直连 Twitch 会超时，
		// 必须让用户知道是出口问题而不是频道问题。
		return nil, fmt.Errorf("连接 Twitch 失败（请检查服务器出站网络或系统代理）: %w", err)
	}
	defer res.Body.Close()

	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("读取 GQL 响应失败: %w", err)
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Twitch GQL 返回 HTTP %d", res.StatusCode)
	}

	var envelopes []gqlEnvelope
	if err := json.Unmarshal(body, &envelopes); err != nil {
		return nil, fmt.Errorf("解析 GQL 响应失败: %w", err)
	}
	if len(envelopes) != len(requests) {
		return nil, fmt.Errorf("GQL 响应条数不符：期望 %d，实际 %d", len(requests), len(envelopes))
	}

	out := make([]gqlResult, len(envelopes))
	for i, env := range envelopes {
		if len(env.Errors) > 0 {
			out[i] = gqlResult{Error: env.Errors[0].Message}
			continue
		}
		out[i] = gqlResult{Data: env.Data}
	}
	return out, nil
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
