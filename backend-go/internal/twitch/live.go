package twitch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"zviewer/backend/internal/netproxy"
)

// Twitch 直播解析。
//
// 与 B站 直播解析（internal/bilibili/live.go）结构对齐：房间信息 + 取流两步，
// 但 Twitch 的「房间号」是频道 login（字母数字下划线），不是数字 id。
//
// 关键差异（实测 2026-12）：
//   - 直播间地址是 twitch.tv/<login>，login 大小写不敏感、展示用 displayName；
//   - 取流必须两步：GQL 拿 PlaybackAccessToken → usher 主清单；
//   - usher 主清单的 CORS 只回显 https://www.twitch.tv，浏览器跨域必败，
//     播放必须经服务器代理或本地 CLI（见前端 url-proxy）；
//   - 清晰度由客户端在 master 清单里自选，接口不支持服务端指定。

// ResolveError 是带业务码的解析错误，供 API 层映射到响应。
type ResolveError struct {
	Code    string
	Message string
}

func (e *ResolveError) Error() string { return e.Message }

func newResolveError(message, code string) *ResolveError {
	return &ResolveError{Code: code, Message: message}
}

// NormalizeResolveError 把任意错误拆成业务码 + 可读文案。
func NormalizeResolveError(err error) (code, message string) {
	if err == nil {
		return "", ""
	}
	var resolveErr *ResolveError
	if errors.As(err, &resolveErr) {
		return resolveErr.Code, resolveErr.Message
	}
	return "TWITCH_RESOLVE_FAILED", err.Error()
}

// loginPattern 匹配频道名：Twitch 允许字母、数字、下划线，长度 4~25。
// 放宽到 1~25，短名交给上游判不存在，避免误伤历史账号。
var loginPattern = regexp.MustCompile(`^[A-Za-z0-9_]{1,25}$`)

// reservedPaths 是 twitch.tv 上不是频道名的首段路径。
var reservedPaths = map[string]bool{
	"directory": true, "videos": true, "search": true, "settings": true,
	"subscriptions": true, "inventory": true, "wallet": true, "drops": true,
	"friends": true, "turbo": true, "downloads": true, "jobs": true,
	"store": true, "p": true, "login": true, "signup": true, "download": true,
	"creatorcamp": true, "legal": true, "privacy": true, "about": true,
}

// ExtractLogin 从直播间链接中提取频道名，无法识别返回空串。
//
// 只认 twitch.tv / www.twitch.tv / m.twitch.tv 的主页形态。剪辑
// （clips.twitch.tv）与录播（/videos/）第一版不支持，返回空。
func ExtractLogin(input string) string {
	trimmed := strings.TrimSpace(input)
	if trimmed == "" {
		return ""
	}
	// 允许直接粘贴裸频道名
	if !strings.Contains(trimmed, "/") && loginPattern.MatchString(trimmed) {
		if reservedPaths[strings.ToLower(trimmed)] {
			return ""
		}
		return trimmed
	}

	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	switch host {
	case "twitch.tv", "www.twitch.tv", "m.twitch.tv":
	default:
		return ""
	}
	segments := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	if len(segments) == 0 || segments[0] == "" {
		return ""
	}
	login := segments[0]
	if reservedPaths[strings.ToLower(login)] {
		return ""
	}
	if !loginPattern.MatchString(login) {
		return ""
	}
	return login
}

// LiveURL 是频道对应的规范链接（添加影片时落库用）。
func LiveURL(login string) string {
	return "https://www.twitch.tv/" + login
}

// Quality 是一条可用清晰度。
type Quality struct {
	// ID 用高度（720 / 480 …），0 表示仅音频。
	ID    int    `json:"id"`
	Label string `json:"label"`
}

// Channel 是频道基础信息。
type Channel struct {
	Login       string `json:"login"`
	DisplayName string `json:"displayName"`
	Avatar      string `json:"avatar,omitempty"`
	Description string `json:"description,omitempty"`
	// Live 表示当前是否在直播。
	Live bool `json:"live"`
	// StreamID 是本次直播的 id（未开播为空）。
	StreamID  string `json:"streamId,omitempty"`
	Title     string `json:"title,omitempty"`
	Game      string `json:"game,omitempty"`
	Viewers   int64  `json:"viewers,omitempty"`
	StartedAt string `json:"startedAt,omitempty"`
	// Preview 是直播预览图（未开播时为空）。
	Preview string `json:"preview,omitempty"`
}

// LiveResolveResult 是一次直播解析结果。
//
// VideoURL 是 usher 主清单地址（m3u8），带 sig/token 签名；
// 未开播时为空。Format 恒为 hls——Twitch 没有 FLV 输出。
type LiveResolveResult struct {
	Channel  *Channel
	Format   string
	VideoURL string
	// Qualities 是主清单里可选的清晰度（降序）。
	Qualities []Quality
	// ExpiresAt 是 token 过期时间（Unix 秒），解析不到时为 0。
	ExpiresAt int64
	// Geoblock 非空表示该频道在当前出口地区不可看。
	Geoblock string
}

// gqlUserData 对应频道查询的 data 结构。
type gqlUserData struct {
	User *struct {
		ID          string `json:"id"`
		Login       string `json:"login"`
		DisplayName string `json:"displayName"`
		Avatar      string `json:"profileImageURL"`
		Description string `json:"description"`
		Broadcast   *struct {
			Title string `json:"title"`
		} `json:"broadcastSettings"`
		Stream *struct {
			ID      string `json:"id"`
			Viewers int64  `json:"viewersCount"`
			Created string `json:"createdAt"`
			Game    *struct {
				Name string `json:"name"`
			} `json:"game"`
			Preview string `json:"previewImageURL"`
		} `json:"stream"`
	} `json:"user"`
}

// ChannelInfo 查询频道与开播状态。
// channelInfoQuery 是频道信息查询体。
const channelInfoQuery = `query ChannelInfo($login: String!) {
  user(login: $login) {
    id
    login
    displayName
    profileImageURL(width: 300)
    description
    broadcastSettings { title }
    stream {
      id
      viewersCount
      createdAt
      game { name }
      previewImageURL(width: 640)
    }
  }
}`

func channelInfoRequest(login string) gqlRequest {
	return gqlRequest{
		OperationName: "ChannelInfo",
		Variables:     map[string]any{"login": login},
		Query:         channelInfoQuery,
	}
}

func (c *Client) ChannelInfo(ctx context.Context, login string) (*Channel, error) {
	data, err := c.doGQL(ctx, []gqlRequest{channelInfoRequest(login)})
	if err != nil {
		return nil, err
	}
	return parseChannel(data[0])
}

// parseChannel 解析频道信息响应体。
func parseChannel(raw json.RawMessage) (*Channel, error) {
	var parsed gqlUserData
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("解析频道信息失败: %w", err)
	}
	if parsed.User == nil {
		return nil, newResolveError("Twitch 频道不存在", "TWITCH_CHANNEL_NOT_FOUND")
	}

	channel := &Channel{
		Login:       parsed.User.Login,
		DisplayName: parsed.User.DisplayName,
		Avatar:      parsed.User.Avatar,
		Description: parsed.User.Description,
	}
	if parsed.User.Broadcast != nil {
		channel.Title = strings.TrimSpace(parsed.User.Broadcast.Title)
	}
	if stream := parsed.User.Stream; stream != nil {
		channel.Live = true
		channel.StreamID = stream.ID
		channel.Viewers = stream.Viewers
		channel.StartedAt = stream.Created
		if stream.Game != nil {
			channel.Game = stream.Game.Name
		}
		// 预览图模板里的 {height} 是占位符，替换成实际高度
		channel.Preview = strings.ReplaceAll(stream.Preview, "{height}", "360")
	}
	return channel, nil
}

// playbackToken 是一次取流令牌。
type playbackToken struct {
	Value     string
	Signature string
	// Expires 来自 value 里的 JSON，Unix 秒。
	Expires  int64
	Geoblock string
}

// tokenQueryHash 是 PlaybackAccessToken 的 persisted query 哈希。
//
// 这是 Twitch 网页端自己用的查询，社区长期维护；失效时 GQL 会返回
// PersistedQueryNotFound，上层会提示升级 CLI/后端。
const tokenQueryHash = "0828119ded1c13477966434e15800ff57ddacf13ba1911c129dc2200705b0712"

// playerTypes 是依次尝试的取流身份，顺序即优先级。
//
// embed 必须排在 site 前面：Twitch 只对 site（网页播放器）身份做服务端
// 广告拼接（#EXT-X-DATERANGE CLASS="twitch-stitched-ad"）。广告期间上游会
// 改发一份 MEDIA-SEQUENCE 从 0 重开的「纯广告清单」，里面只有那张
// "Commercial break in progress" 占位图，播放器时间线因此断裂、卡在广告图上
// 不动（实测 2026-12）。embed 身份实测不下发拼接广告，清单序号连续推进。
// site 留作兜底：万一某频道禁止嵌入，还能退回网页身份。
var playerTypes = []string{"embed", "site"}

// liveTokenRequest 构造直播取流令牌请求（persisted query）。
func liveTokenRequest(login, playerType string) gqlRequest {
	ext := &gqlExtensions{}
	ext.PersistedQuery.Version = 1
	ext.PersistedQuery.Sha256Hash = tokenQueryHash
	return gqlRequest{
		OperationName: "PlaybackAccessToken",
		Variables: map[string]any{
			"isLive":     true,
			"login":      login,
			"isVod":      false,
			"vodID":      "",
			"playerType": playerType,
		},
		Extensions: ext,
	}
}

// decodePlaybackToken 解析令牌节点。field 是响应里的节点名（直播与录播不同），
// label 只用于错误文案。
func decodePlaybackToken(raw json.RawMessage, field, label string) (*playbackToken, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, fmt.Errorf("解析%s令牌失败: %w", label, err)
	}
	var node struct {
		Value     string `json:"value"`
		Signature string `json:"signature"`
	}
	if b, ok := fields[field]; ok {
		if err := json.Unmarshal(b, &node); err != nil {
			return nil, fmt.Errorf("解析%s令牌失败: %w", label, err)
		}
	}
	if node.Value == "" {
		return nil, newResolveError("获取 Twitch "+label+"取流令牌失败", "TWITCH_TOKEN_MISSING")
	}

	token := &playbackToken{Value: node.Value, Signature: node.Signature}
	// value 本身是一段 JSON 字符串，里面有 expires 与 geoblock_reason
	var valueJSON struct {
		Expires  int64  `json:"expires"`
		Geoblock string `json:"geoblock_reason"`
	}
	if err := json.Unmarshal([]byte(token.Value), &valueJSON); err == nil {
		token.Expires = valueJSON.Expires
		token.Geoblock = strings.TrimSpace(valueJSON.Geoblock)
	}
	return token, nil
}

// playbackToken 按指定取流身份取令牌。
func (c *Client) playbackToken(ctx context.Context, login, playerType string) (*playbackToken, error) {
	data, err := c.doGQL(ctx, []gqlRequest{liveTokenRequest(login, playerType)})
	if err != nil {
		return nil, err
	}
	return decodePlaybackToken(data[0], "streamPlaybackAccessToken", "直播")
}

// channelAndToken 用一次 GQL 批量请求同时拿频道信息与首个取流身份的令牌。
//
// 两者都只依赖 login，原本是两次串行请求（冷启动每次 ~300-800ms）。合并后
// 少一个完整 RTT。令牌失败不算致命：频道未开播时本来就没有令牌，而
// 「未开播」这个结论正是靠频道信息给出的。
func (c *Client) channelAndToken(ctx context.Context, login, playerType string) (*Channel, *playbackToken, error) {
	results, err := c.doGQLBatch(ctx, []gqlRequest{
		channelInfoRequest(login),
		liveTokenRequest(login, playerType),
	})
	if err != nil {
		return nil, nil, err
	}
	if results[0].Error != "" {
		return nil, nil, newResolveError("Twitch 接口返回错误: "+results[0].Error, "TWITCH_GQL_ERROR")
	}
	channel, err := parseChannel(results[0].Data)
	if err != nil {
		return nil, nil, err
	}
	if results[1].Error != "" {
		return channel, nil, nil
	}
	token, tokenErr := decodePlaybackToken(results[1].Data, "streamPlaybackAccessToken", "直播")
	if tokenErr != nil {
		return channel, nil, nil
	}
	return channel, token, nil
}

// usherURL 拼出主清单地址。
//
// p 是防缓存随机数；supported_codecs=avc1 让上游只给浏览器能硬解的轨道
// （Twitch 也会下发 HEVC，Safari 之外的浏览器放不了）。
func usherURL(login string, token *playbackToken) string {
	query := url.Values{}
	query.Set("allow_source", "true")
	query.Set("allow_audio_only", "true")
	query.Set("p", strconv.FormatInt(rand.Int64N(9_000_000)+1_000_000, 10))
	query.Set("player", "twitchweb")
	query.Set("playlist_include_framerate", "true")
	query.Set("supported_codecs", "avc1")
	query.Set("sig", token.Signature)
	query.Set("token", token.Value)
	return fmt.Sprintf("https://usher.ttvnw.net/api/channel/hls/%s.m3u8?%s", login, query.Encode())
}

// resolutionPattern 匹配主清单里的分辨率声明。
var resolutionPattern = regexp.MustCompile(`RESOLUTION=(\d+)x(\d+)`)

// parseQualities 从主清单提取清晰度（按高度降序，音频轨排最后）。
func parseQualities(manifest string) []Quality {
	seen := map[int]bool{}
	out := make([]Quality, 0, 6)
	audioOnly := false
	for _, line := range strings.Split(manifest, "\n") {
		line = strings.TrimSpace(line)
		if strings.Contains(line, `NAME="audio_only"`) {
			audioOnly = true
		}
		if !strings.HasPrefix(line, "#EXT-X-STREAM-INF:") {
			continue
		}
		m := resolutionPattern.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		height, err := strconv.Atoi(m[2])
		if err != nil || height <= 0 || seen[height] {
			continue
		}
		seen[height] = true
		out = append(out, Quality{ID: height, Label: fmt.Sprintf("%dp", height)})
	}
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j].ID > out[j-1].ID; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	if audioOnly {
		out = append(out, Quality{ID: 0, Label: "仅音频"})
	}
	return out
}

// ResolveLive 解析直播间取流地址。
//
// 未开播不是错误：返回 LiveStatus=0、VideoURL 为空，由调用方提示。
// 这里会额外拉一次主清单：既验证地址可用（未开播时 usher 返回 404），
// 也顺便解析出清晰度列表给 UI。
func (c *Client) ResolveLive(ctx context.Context, login string) (*LiveResolveResult, error) {
	// 命中缓存直接返回（见 cache.go）：反复打开同一频道不必再走 GQL + 清单
	if hit := c.cachedLive(login); hit != nil {
		return hit, nil
	}

	// 频道信息与首个取流身份合并成一次 GQL：省一个完整 RTT
	channel, firstToken, err := c.channelAndToken(ctx, login, playerTypes[0])
	if err != nil {
		return nil, err
	}
	result := &LiveResolveResult{Channel: channel, Format: "hls"}
	if !channel.Live {
		return result, nil
	}

	// 依次尝试取流身份（见 playerTypes 的说明）：拿到 200 即胜出。
	// 未开播是频道状态，换身份也没用，直接返回。
	var (
		manifest   string
		status     int
		lastErr    error
		lastCode   = "TWITCH_PLAYBACK_FAILED"
		lastReason = ""
	)
	for i, playerType := range playerTypes {
		var (
			token    *playbackToken
			tokenErr error
		)
		if i == 0 && firstToken != nil {
			token = firstToken
		} else {
			token, tokenErr = c.playbackToken(ctx, login, playerType)
		}
		if tokenErr != nil {
			lastErr = tokenErr
			continue
		}
		if token.Geoblock != "" {
			result.Geoblock = token.Geoblock
			return result, newResolveError("该频道在当前地区不可观看："+token.Geoblock, "TWITCH_GEOBLOCK")
		}
		result.ExpiresAt = token.Expires
		result.VideoURL = usherURL(login, token)

		manifest, status, err = c.fetchManifest(ctx, result.VideoURL)
		if err != nil {
			lastErr = err
			continue
		}
		lastErr = nil
		if status == http.StatusOK {
			break
		}
		if status == http.StatusNotFound {
			// 上游说不存在：通常刚下播（token 是下播前取的）
			return result, newResolveError("主播当前未开播", "TWITCH_OFFLINE")
		}
		if status == http.StatusForbidden {
			lastCode, lastReason = "TWITCH_FORBIDDEN", "Twitch 拒绝取流（可能需要订阅或地区受限）"
			continue
		}
		lastCode, lastReason = "TWITCH_PLAYBACK_FAILED", fmt.Sprintf("获取直播流失败（HTTP %d）", status)
	}
	if lastErr != nil {
		return result, lastErr
	}
	if status != http.StatusOK {
		return result, newResolveError(lastReason, lastCode)
	}
	result.Qualities = parseQualities(manifest)
	if len(result.Qualities) == 0 {
		return result, newResolveError("直播间暂无可用的播放地址", "TWITCH_NO_STREAM")
	}
	c.storeLive(login, result)
	return result, nil
}

// fetchManifest 拉一次主清单，返回正文与状态码。
func (c *Client) fetchManifest(ctx context.Context, rawURL string) (string, int, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", 0, fmt.Errorf("构造清单请求失败: %w", err)
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")

	res, err := c.http.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("拉取 Twitch 直播清单失败: %w", err)
	}
	defer res.Body.Close()

	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return "", res.StatusCode, fmt.Errorf("读取直播清单失败: %w", err)
	}
	manifest := string(body)
	// 清单里的子清单与分片可能落在别的主机（往期直播在 Twitch 的 CloudFront
	// distribution 上），这里登记它们，媒体代理才能对这批域名改用 DoH 解析。
	// 每次播放都会重新解析，所以登记一定早于分片请求，不必持久化。
	if res.StatusCode == http.StatusOK {
		netproxy.CollectCDNHosts(manifest)
	}
	return manifest, res.StatusCode, nil
}

// Expired 判断取流地址是否已过期（留 60s 余量，避免播出中途失效）。
func Expired(expiresAt int64, now time.Time) bool {
	if expiresAt <= 0 {
		return false
	}
	return now.Add(60*time.Second).Unix() >= expiresAt
}
