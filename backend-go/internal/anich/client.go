package anich

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/netproxy"
)

// httpClient 走 netproxy（环境变量 > 系统代理 > 直连）；测试用 SetTransport 替换。
var httpClient = &http.Client{Transport: netproxy.Transport()}

// SetTransport 替换底层 transport（仅测试用），返回恢复函数
func SetTransport(transport http.RoundTripper) func() {
	previous := httpClient
	if transport == nil {
		httpClient = &http.Client{Transport: netproxy.Transport()}
	} else {
		httpClient = &http.Client{Transport: transport}
	}
	return func() { httpClient = previous }
}

const (
	userAgent           = "AniCh/1.5.32"
	maxResponseBytes    = 16 << 20
	configReqTimeout    = 8 * time.Second
	apiReqTimeout       = 20 * time.Second
	probeReqTimeout     = 2 * time.Second
	defaultConfigTTL    = 15 * time.Minute
	defaultConfigStale  = 24 * time.Hour
	defaultCooldown     = 10 * time.Second
	defaultProbeCount   = 4
	defaultProbeTimeout = 2 * time.Second
)

// Client 封装 AniCh 配置发现、限流冷却与读接口调用
type Client struct {
	now          func() time.Time
	configTTL    time.Duration
	configStale  time.Duration
	cooldown     time.Duration
	probeTimeout time.Duration
	probeCount   int

	configMu    sync.Mutex
	config      *Config
	lastSuccess time.Time
	lastAttempt time.Time
	loading     bool
	loadCh      chan struct{}

	blockMu      sync.Mutex
	blockedUntil time.Time
}

// NewClient 构造带默认 TTL / 冷却配置的客户端
func NewClient() *Client {
	return &Client{
		now:          time.Now,
		configTTL:    defaultConfigTTL,
		configStale:  defaultConfigStale,
		cooldown:     defaultCooldown,
		probeTimeout: defaultProbeTimeout,
		probeCount:   defaultProbeCount,
	}
}

func (c *Client) clientNow() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *Client) cooldownError() error {
	c.blockMu.Lock()
	defer c.blockMu.Unlock()
	if c.blockedUntil.IsZero() {
		return nil
	}
	if c.clientNow().Before(c.blockedUntil) {
		return ErrRateLimited
	}
	return nil
}

func (c *Client) blockForCooldown() {
	c.blockMu.Lock()
	until := c.clientNow().Add(c.cooldown)
	if until.After(c.blockedUntil) {
		c.blockedUntil = until
	}
	c.blockMu.Unlock()
}

// doRequest 发一次 GET；429 会写入冷却时间并返回 ErrRateLimited
func (c *Client) doRequest(
	ctx context.Context,
	rawURL string,
	headers map[string]string,
	timeout time.Duration,
) (int, []byte, string, error) {
	if err := c.cooldownError(); err != nil {
		return 0, nil, "", err
	}
	if timeout <= 0 {
		timeout = apiReqTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, nil, "", fmt.Errorf("AniCh 请求构造失败: %w", err)
	}
	req.Header.Set("User-Agent", userAgent)
	for key, value := range headers {
		req.Header.Set(key, value)
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return 0, nil, "", fmt.Errorf("AniCh 请求超时 (%s)", timeout)
		}
		return 0, nil, "", fmt.Errorf("AniCh 请求失败: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return 0, nil, "", fmt.Errorf("读取 AniCh 响应失败: %w", err)
	}
	contentType := resp.Header.Get("Content-Type")
	if resp.StatusCode == http.StatusTooManyRequests {
		c.blockForCooldown()
		return resp.StatusCode, body, contentType, ErrRateLimited
	}
	return resp.StatusCode, body, contentType, nil
}

// SearchBangumi 调 /bangumi/search（首页 skip=0）
func (c *Client) SearchBangumi(ctx context.Context, keyword string) ([]BangumiItem, error) {
	path := "/bangumi/search?keyword=" + url.QueryEscape(keyword) + "&skip=0"
	raw, err := c.getProto(ctx, path)
	if err != nil {
		return nil, err
	}
	items, err := DecodeSearchResponse(raw)
	if err != nil {
		return nil, fmt.Errorf("AniCh 搜索响应解析失败: %w", err)
	}
	return items, nil
}

// FetchEpisodes 调 /bangumi/episodes/{id}
func (c *Client) FetchEpisodes(ctx context.Context, bangumiID uint32) ([]EpisodeData, error) {
	path := "/bangumi/episodes/" + strconv.FormatUint(uint64(bangumiID), 10)
	raw, err := c.getProto(ctx, path)
	if err != nil {
		return nil, err
	}
	items, err := DecodeEpisodesResponse(raw)
	if err != nil {
		return nil, fmt.Errorf("AniCh 分集响应解析失败: %w", err)
	}
	return items, nil
}

// FetchVod 调 /vod/{bangumiId}/{episode}
func (c *Client) FetchVod(ctx context.Context, bangumiID, episode uint32) ([]VodItem, error) {
	path := "/vod/" + strconv.FormatUint(uint64(bangumiID), 10) + "/" +
		strconv.FormatUint(uint64(episode), 10)
	raw, err := c.getProto(ctx, path)
	if err != nil {
		return nil, err
	}
	items, err := DecodeVodResponse(raw)
	if err != nil {
		return nil, fmt.Errorf("AniCh 片源响应解析失败: %w", err)
	}
	return items, nil
}

// getProto 按配置里的 baseUrl 与 apis[] 依次尝试，返回已还原成字节的 protobuf
func (c *Client) getProto(ctx context.Context, path string) ([]byte, error) {
	body, err := c.getBody(ctx, path)
	if err != nil {
		return nil, err
	}
	return decodeProtoBody(body)
}

// getBody 按配置里的 baseUrl 与 apis[] 依次尝试，返回 200 的原始响应体
func (c *Client) getBody(ctx context.Context, path string) ([]byte, error) {
	cfg, err := c.CurrentConfig(ctx)
	if err != nil {
		return nil, err
	}
	bases := make([]string, 0, len(cfg.APIS)+1)
	seen := make(map[string]struct{}, len(cfg.APIS)+1)
	addBase := func(raw string) {
		base := normalizeBaseURL(raw)
		if base == "" {
			return
		}
		if _, ok := seen[base]; ok {
			return
		}
		seen[base] = struct{}{}
		bases = append(bases, base)
	}
	addBase(cfg.BaseURL)
	for _, item := range cfg.APIS {
		addBase(item)
	}
	if len(bases) == 0 {
		for _, item := range defaultBootstrap {
			addBase(item)
		}
	}

	var lastErr error
	for _, base := range bases {
		status, body, _, err := c.doRequest(ctx, base+path, nil, apiReqTimeout)
		if err != nil {
			if errors.Is(err, ErrRateLimited) {
				return nil, err
			}
			lastErr = err
			continue
		}
		if status == http.StatusOK {
			return body, nil
		}
		if message := upstreamMessage(body); message != "" {
			lastErr = fmt.Errorf("AniCh 上游返回 %d: %s", status, message)
		} else {
			lastErr = fmt.Errorf("AniCh 上游返回 %d", status)
		}
		// 5xx 可能是单节点故障，继续尝试 apis[] 里的其他域名
		if status >= http.StatusInternalServerError {
			continue
		}
		return nil, lastErr
	}
	if lastErr == nil {
		lastErr = errors.New("AniCh 请求失败")
	}
	return nil, lastErr
}

// decodeProtoBody 兼容裸 protobuf 与「JSON 数字数组」两种响应形态
func decodeProtoBody(body []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, nil
	}
	switch trimmed[0] {
	case '[':
		var numbers []int
		if err := json.Unmarshal(trimmed, &numbers); err != nil {
			return nil, fmt.Errorf("AniCh 响应数字数组解析失败: %w", err)
		}
		out := make([]byte, len(numbers))
		for i, number := range numbers {
			if number < 0 || number > 255 {
				return nil, fmt.Errorf("AniCh 响应字节越界: %d", number)
			}
			out[i] = byte(number)
		}
		return out, nil
	case '{':
		var payload struct {
			Error   bool   `json:"error"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal(trimmed, &payload); err == nil && strings.TrimSpace(payload.Message) != "" {
			return nil, errors.New(strings.TrimSpace(payload.Message))
		}
		return nil, errors.New("AniCh 返回了 JSON 错误")
	default:
		// 裸 protobuf 必须原样返回：首字节可能是 0x0a 等会被 TrimSpace 削掉的二进制
		return body, nil
	}
}

// getExternal 请求配置里的第三方服务（B站弹幕代理、腾讯视频、弹弹play、BT 搜索等）：
// 不走 AniCh 的 429 冷却，响应若为 gzip（按魔数判断）自动解压
func (c *Client) getExternal(ctx context.Context, rawURL string, timeout time.Duration) (int, []byte, error) {
	if timeout <= 0 {
		timeout = apiReqTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, nil, fmt.Errorf("请求构造失败: %w", err)
	}
	req.Header.Set("User-Agent", userAgent)

	resp, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return 0, nil, fmt.Errorf("请求超时 (%s)", timeout)
		}
		return 0, nil, fmt.Errorf("请求失败: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return 0, nil, fmt.Errorf("读取响应失败: %w", err)
	}
	// 上游可能已由 http.Transport 透明解压（Content-Encoding 被去掉），这里按魔数兜底
	if len(body) >= 2 && body[0] == 0x1f && body[1] == 0x8b {
		reader, gzipErr := gzip.NewReader(bytes.NewReader(body))
		if gzipErr != nil {
			return 0, nil, fmt.Errorf("gzip 解压失败: %w", gzipErr)
		}
		unzipped, readErr := io.ReadAll(io.LimitReader(reader, maxResponseBytes))
		closeErr := reader.Close()
		if readErr != nil {
			return 0, nil, fmt.Errorf("gzip 解压失败: %w", readErr)
		}
		if closeErr != nil {
			return 0, nil, fmt.Errorf("gzip 解压失败: %w", closeErr)
		}
		body = unzipped
	}
	return resp.StatusCode, body, nil
}

// getExternalBody 请求第三方服务并返回 200 的响应体
func (c *Client) getExternalBody(ctx context.Context, rawURL string, timeout time.Duration) ([]byte, error) {
	status, body, err := c.getExternal(ctx, rawURL, timeout)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		if message := upstreamMessage(body); message != "" {
			return nil, fmt.Errorf("第三方服务返回 %d: %s", status, message)
		}
		return nil, fmt.Errorf("第三方服务返回 %d", status)
	}
	return body, nil
}

func upstreamMessage(body []byte) string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return ""
	}
	var payload struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(trimmed, &payload); err != nil {
		return ""
	}
	return strings.TrimSpace(payload.Message)
}

// probeMedia 用 Range GET 探测线路是否可达；CDN 拒绝 HEAD 时不至于误杀
func (c *Client) probeMedia(ctx context.Context, rawURL string) bool {
	timeout := c.probeTimeout
	if timeout <= 0 {
		timeout = probeReqTimeout
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return false
	}
	req.Header.Set("Range", "bytes=0-0")
	req.Header.Set("User-Agent", userAgent)
	resp, err := httpClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusPartialContent,
		http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	default:
		return false
	}
}

// logConfigFallback 记录配置刷新失败后沿用旧配置
func logConfigFallback(err error) {
	if err != nil {
		log.Printf("[anich] 配置刷新失败，沿用旧配置: %v", err)
	}
}
