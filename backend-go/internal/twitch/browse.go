package twitch

// 频道搜索与往期直播（VOD）。
//
// 直播只覆盖「正在播」的频道；离线主播要能看，必须走录播链路：
// GQL 取 videoPlaybackAccessToken → usher /vod/<id>.m3u8。
//
// 实测 2026-12：
//   - searchFor 不能带 target 参数：传 null 返回 service error，传枚举值
//     CHANNEL 会被拒（Expected value of type "SearchForTarget"），省略即正常；
//   - user.videos(type: ARCHIVE) 返回往期直播，id 是纯数字 vodID；
//   - profileImageURL 只接受有限尺寸（300/600 实测可用），传 100 会让整条
//     查询返回 service error——所以搜索与录播一律用 300；
//   - 往期直播的清单同样是 HLS，清晰度结构与直播一致。

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// VOD 是一条往期直播（Twitch 术语 archive）。
type VOD struct {
	ID string `json:"id"`
	// Title 是这场直播的标题。
	Title string `json:"title"`
	// LengthSeconds 是总时长，前端用来显示进度与时长。
	LengthSeconds int    `json:"lengthSeconds"`
	Thumbnail     string `json:"thumbnail,omitempty"`
	// CreatedAt 是开播时间（RFC3339）。
	CreatedAt string `json:"createdAt,omitempty"`
	Views     int64  `json:"views,omitempty"`
	Game      string `json:"game,omitempty"`
	// OwnerLogin/OwnerName/OwnerAvatar 来自 video.owner，添加影片时用来做标题与封面兜底。
	OwnerLogin  string `json:"ownerLogin,omitempty"`
	OwnerName   string `json:"ownerName,omitempty"`
	OwnerAvatar string `json:"ownerAvatar,omitempty"`
}

// vodIDPattern 匹配 vodID：Twitch 的录播 id 是纯数字。
var vodIDPattern = regexp.MustCompile(`^\d{1,20}$`)

// ExtractVOD 从录播链接中提取 vodID，无法识别返回空串。
//
// 只认 twitch.tv/videos/<数字> 形态（可带 ?t= 之类的查询串）。
func ExtractVOD(input string) string {
	trimmed := strings.TrimSpace(input)
	if trimmed == "" {
		return ""
	}
	// 裸 vodID 也接受：搜索结果里回填时可能只带数字
	if !strings.Contains(trimmed, "/") && vodIDPattern.MatchString(trimmed) {
		return trimmed
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return ""
	}
	switch strings.ToLower(parsed.Hostname()) {
	case "twitch.tv", "www.twitch.tv", "m.twitch.tv", "go.twitch.tv":
	default:
		return ""
	}
	segments := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	if len(segments) < 2 || !strings.EqualFold(segments[0], "videos") {
		return ""
	}
	if !vodIDPattern.MatchString(segments[1]) {
		return ""
	}
	return segments[1]
}

// VODURL 是录播对应的规范链接（添加影片时落库用）。
func VODURL(vodID string) string {
	return "https://www.twitch.tv/videos/" + vodID
}

// gqlStreamNode 是 GQL 里 stream 字段的公共结构（直播中才有值）。
type gqlStreamNode struct {
	ID      string `json:"id"`
	Viewers int64  `json:"viewersCount"`
	Created string `json:"createdAt"`
	Game    *struct {
		Name string `json:"name"`
	} `json:"game"`
	Preview string `json:"previewImageURL"`
}

// gqlUserNode 是 GQL 里 User 类型的公共结构（搜索与频道查询共用）。
type gqlUserNode struct {
	ID          string `json:"id"`
	Login       string `json:"login"`
	DisplayName string `json:"displayName"`
	Avatar      string `json:"profileImageURL"`
	Description string `json:"description"`
	Broadcast   *struct {
		Title string `json:"title"`
	} `json:"broadcastSettings"`
	Stream *gqlStreamNode `json:"stream"`
}

// toChannel 把 GQL 节点转成 Channel。
func (u *gqlUserNode) toChannel() *Channel {
	channel := &Channel{
		Login:       u.Login,
		DisplayName: u.DisplayName,
		Avatar:      u.Avatar,
		Description: u.Description,
	}
	if u.Broadcast != nil {
		channel.Title = strings.TrimSpace(u.Broadcast.Title)
	}
	if s := u.Stream; s != nil {
		channel.Live = true
		channel.StreamID = s.ID
		channel.Viewers = s.Viewers
		channel.StartedAt = s.Created
		if s.Game != nil {
			channel.Game = s.Game.Name
		}
		channel.Preview = strings.ReplaceAll(s.Preview, "{height}", "360")
	}
	return channel
}

// SearchChannels 按关键词搜索频道，包含未开播的频道。
//
// searchFor 的 target 参数必须省略（见文件头实测说明）；limit 在本地截断，
// 上游不接受 first 参数。
func (c *Client) SearchChannels(ctx context.Context, keyword string, limit int) ([]*Channel, error) {
	keyword = strings.TrimSpace(keyword)
	if keyword == "" {
		return nil, newResolveError("请输入要搜索的频道或主播", "TWITCH_SEARCH_EMPTY")
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 40 {
		limit = 40
	}

	const query = `query Search($query: String!) {
  searchFor(userQuery: $query, platform: "web") {
    channels {
      items {
        ... on User {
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
      }
    }
  }
}`
	data, err := c.doGQL(ctx, []gqlRequest{{
		OperationName: "Search",
		Variables:     map[string]any{"query": keyword},
		Query:         query,
	}})
	if err != nil {
		return nil, err
	}

	var parsed struct {
		SearchFor struct {
			Channels struct {
				Items []gqlUserNode `json:"items"`
			} `json:"channels"`
		} `json:"searchFor"`
	}
	if err := json.Unmarshal(data[0], &parsed); err != nil {
		return nil, fmt.Errorf("解析搜索结果失败: %w", err)
	}

	items := parsed.SearchFor.Channels.Items
	out := make([]*Channel, 0, len(items))
	seen := make(map[string]bool, len(items))
	for i := range items {
		node := &items[i]
		if node.Login == "" || seen[strings.ToLower(node.Login)] {
			continue
		}
		seen[strings.ToLower(node.Login)] = true
		out = append(out, node.toChannel())
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

// ListVODs 列出频道的往期直播，按开播时间倒序。
func (c *Client) ListVODs(ctx context.Context, login string, limit int) ([]VOD, error) {
	login = strings.TrimSpace(login)
	if login == "" {
		return nil, newResolveError("缺少频道名", "TWITCH_LOGIN_MISSING")
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}

	const query = `query ChannelVideos($login: String!, $first: Int) {
  user(login: $login) {
    videos(first: $first, type: ARCHIVE, sort: TIME) {
      edges {
        node {
          id
          title
          lengthSeconds
          previewThumbnailURL(width: 320)
          createdAt
          viewCount
          game { name }
        }
      }
    }
  }
}`
	data, err := c.doGQL(ctx, []gqlRequest{{
		OperationName: "ChannelVideos",
		Variables:     map[string]any{"login": login, "first": limit},
		Query:         query,
	}})
	if err != nil {
		return nil, err
	}

	var parsed struct {
		User *struct {
			Videos struct {
				Edges []struct {
					Node struct {
						ID            string `json:"id"`
						Title         string `json:"title"`
						LengthSeconds int    `json:"lengthSeconds"`
						Thumbnail     string `json:"previewThumbnailURL"`
						CreatedAt     string `json:"createdAt"`
						Views         int64  `json:"viewCount"`
						Game          *struct {
							Name string `json:"name"`
						} `json:"game"`
					} `json:"node"`
				} `json:"edges"`
			} `json:"videos"`
		} `json:"user"`
	}
	if err := json.Unmarshal(data[0], &parsed); err != nil {
		return nil, fmt.Errorf("解析往期直播失败: %w", err)
	}
	if parsed.User == nil {
		return nil, newResolveError("Twitch 频道不存在", "TWITCH_CHANNEL_NOT_FOUND")
	}

	edges := parsed.User.Videos.Edges
	out := make([]VOD, 0, len(edges))
	for _, edge := range edges {
		node := edge.Node
		if node.ID == "" {
			continue
		}
		vod := VOD{
			ID:            node.ID,
			Title:         strings.TrimSpace(node.Title),
			LengthSeconds: node.LengthSeconds,
			CreatedAt:     node.CreatedAt,
			Views:         node.Views,
			// 缩略图模板里的 {height} 是占位符，320 宽对应 180 高（16:9）
			Thumbnail: strings.ReplaceAll(node.Thumbnail, "{height}", "180"),
		}
		if node.Game != nil {
			vod.Game = node.Game.Name
		}
		out = append(out, vod)
	}
	return out, nil
}

// VODResolveResult 是一次往期直播解析结果。
type VODResolveResult struct {
	VOD *VOD
	// VideoURL 是 usher 的录播主清单地址（m3u8，带 sig/token 签名）。
	VideoURL  string
	Qualities []Quality
	ExpiresAt int64
	Geoblock  string
	// Manifest 是解析时顺手抓到的主清单原文。
	//
	// 解析清晰度列表本来就要求完整读一遍主清单，观众点播放时播放器会再
	// 请求一次同一个 URL。留给上层写入代理缓存，可省掉一次完整的上游往返
	// （实测 1.8s）。不参与 JSON 序列化。
	Manifest string
}

// videoQuery 查单条录播的基础信息。
const videoQuery = `query VideoInfo($id: ID!) {
  video(id: $id) {
    id
    title
    lengthSeconds
    previewThumbnailURL(width: 320)
    createdAt
    viewCount
    game { name }
    owner { login displayName profileImageURL(width: 300) }
  }
}`

// vodTokenQuery 是录播的取流令牌查询。
//
// 与直播的 persisted query 不同，录播令牌用显式查询（videoPlaybackAccessToken），
// 实测 embed 与 site 身份都能拿到，且录播没有服务端拼接广告。
const vodTokenQuery = `query VideoAccessToken($vodID: ID!, $playerType: String!) {
  videoPlaybackAccessToken(id: $vodID, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) {
    value
    signature
  }
}`

// ResolveVOD 解析往期直播的取流地址。
func (c *Client) ResolveVOD(ctx context.Context, vodID string) (*VODResolveResult, error) {
	vodID = strings.TrimSpace(vodID)
	if !vodIDPattern.MatchString(vodID) {
		return nil, newResolveError("无法识别 Twitch 录播地址", "TWITCH_VOD_INVALID")
	}

	// 命中缓存直接返回（见 cache.go）
	if hit := c.cachedVOD(vodID); hit != nil {
		return hit, nil
	}

	// 录播信息与首个取流身份合并成一次 GQL：省一个完整 RTT
	info, firstToken, err := c.videoAndToken(ctx, vodID, playerTypes[0])
	if err != nil {
		return nil, err
	}
	result := &VODResolveResult{VOD: info}

	var (
		manifest   string
		status     int
		lastErr    error
		lastCode   = "TWITCH_VOD_FAILED"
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
			token, tokenErr = c.vodToken(ctx, vodID, playerType)
		}
		if tokenErr != nil {
			lastErr = tokenErr
			continue
		}
		// 与直播（ResolveLive）对齐：地区受限直接给明确错误，
		// 不再落到「获取往期直播失败（HTTP 403）」这种误导文案
		if token.Geoblock != "" {
			result.Geoblock = token.Geoblock
			return result, newResolveError("该录播在当前地区不可观看："+token.Geoblock, "TWITCH_GEOBLOCK")
		}
		result.ExpiresAt = token.Expires
		result.VideoURL = vodUsherURL(vodID, token)

		manifest, status, err = c.fetchManifest(ctx, result.VideoURL)
		if err != nil {
			lastErr = err
			continue
		}
		lastErr = nil
		if status == 200 {
			break
		}
		if status == 404 {
			return result, newResolveError("该录播已过期或被删除", "TWITCH_VOD_GONE")
		}
		if status == http.StatusForbidden {
			lastCode, lastReason = "TWITCH_FORBIDDEN", "Twitch 拒绝取流（可能需要订阅或地区受限）"
			continue
		}
		lastCode, lastReason = "TWITCH_VOD_FAILED", fmt.Sprintf("获取往期直播失败（HTTP %d）", status)
	}
	if lastErr != nil {
		return result, lastErr
	}
	if status != 200 {
		return result, newResolveError(lastReason, lastCode)
	}

	result.Qualities = parseQualities(manifest)
	if len(result.Qualities) == 0 {
		return result, newResolveError("该录播暂无可用的播放地址", "TWITCH_NO_STREAM")
	}
	result.Manifest = manifest
	c.storeVOD(vodID, result)
	return result, nil
}

// videoAndToken 用一次 GQL 批量请求同时拿录播信息与首个取流身份的令牌。
//
// 两者都只依赖 vodID，原本是两次串行请求。合并后少一个完整 RTT。
// 令牌失败不致命：过期录播的结论来自 video 节点，仍然要给得出。
func (c *Client) videoAndToken(ctx context.Context, vodID, playerType string) (*VOD, *playbackToken, error) {
	results, err := c.doGQLBatch(ctx, []gqlRequest{
		videoInfoRequest(vodID),
		vodTokenRequest(vodID, playerType),
	})
	if err != nil {
		return nil, nil, err
	}
	if results[0].Error != "" {
		return nil, nil, newResolveError("Twitch 接口返回错误: "+results[0].Error, "TWITCH_GQL_ERROR")
	}
	vod, err := parseVideoInfo(results[0].Data)
	if err != nil {
		return nil, nil, err
	}
	if results[1].Error != "" {
		return vod, nil, nil
	}
	token, tokenErr := decodePlaybackToken(results[1].Data, "videoPlaybackAccessToken", "录播")
	if tokenErr != nil {
		return vod, nil, nil
	}
	return vod, token, nil
}

func videoInfoRequest(vodID string) gqlRequest {
	return gqlRequest{
		OperationName: "VideoInfo",
		Variables:     map[string]any{"id": vodID},
		Query:         videoQuery,
	}
}

func vodTokenRequest(vodID, playerType string) gqlRequest {
	return gqlRequest{
		OperationName: "VideoAccessToken",
		Variables:     map[string]any{"vodID": vodID, "playerType": playerType},
		Query:         vodTokenQuery,
	}
}

// videoInfo 查单条录播的标题、时长与封面。
func (c *Client) videoInfo(ctx context.Context, vodID string) (*VOD, error) {
	data, err := c.doGQL(ctx, []gqlRequest{videoInfoRequest(vodID)})
	if err != nil {
		return nil, err
	}
	return parseVideoInfo(data[0])
}

// parseVideoInfo 解析录播信息响应体。
func parseVideoInfo(raw json.RawMessage) (*VOD, error) {
	var parsed struct {
		Video *struct {
			ID            string `json:"id"`
			Title         string `json:"title"`
			LengthSeconds int    `json:"lengthSeconds"`
			Thumbnail     string `json:"previewThumbnailURL"`
			CreatedAt     string `json:"createdAt"`
			Views         int64  `json:"viewCount"`
			Game          *struct {
				Name string `json:"name"`
			} `json:"game"`
			Owner *struct {
				Login       string `json:"login"`
				DisplayName string `json:"displayName"`
				Avatar      string `json:"profileImageURL"`
			} `json:"owner"`
		} `json:"video"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("解析录播信息失败: %w", err)
	}
	if parsed.Video == nil {
		return nil, newResolveError("该录播已过期或被删除", "TWITCH_VOD_GONE")
	}

	v := parsed.Video
	vod := &VOD{
		ID:            v.ID,
		Title:         strings.TrimSpace(v.Title),
		LengthSeconds: v.LengthSeconds,
		CreatedAt:     v.CreatedAt,
		Views:         v.Views,
		Thumbnail:     strings.ReplaceAll(v.Thumbnail, "{height}", "180"),
	}
	if v.Game != nil {
		vod.Game = v.Game.Name
	}
	if v.Owner != nil {
		vod.OwnerLogin = v.Owner.Login
		vod.OwnerName = v.Owner.DisplayName
		vod.OwnerAvatar = v.Owner.Avatar
	}
	return vod, nil
}

// vodToken 取录播取流令牌。
func (c *Client) vodToken(ctx context.Context, vodID, playerType string) (*playbackToken, error) {
	data, err := c.doGQL(ctx, []gqlRequest{vodTokenRequest(vodID, playerType)})
	if err != nil {
		return nil, err
	}
	return decodePlaybackToken(data[0], "videoPlaybackAccessToken", "录播")
}

// vodUsherURL 拼出录播主清单地址。
//
// 与直播的 /api/channel/hls/<login>.m3u8 不同，录播走 /vod/<vodID>.m3u8；
// 参数里不能带 allow_audio_only（录播没有独立音频轨），否则上游 400。
func vodUsherURL(vodID string, token *playbackToken) string {
	query := url.Values{}
	query.Set("allow_source", "true")
	query.Set("player", "twitchweb")
	query.Set("playlist_include_framerate", "true")
	query.Set("supported_codecs", "avc1")
	query.Set("sig", token.Signature)
	query.Set("token", token.Value)
	query.Set("p", strconv.FormatInt(rand.Int64N(9_000_000)+1_000_000, 10))
	return fmt.Sprintf("https://usher.ttvnw.net/vod/%s.m3u8?%s", vodID, query.Encode())
}
