// Package mediaapi 是 Emby / Jellyfin 共用的传输与 wire DTO 层
//
// 两者同属 MediaBrowser 协议族，但 12.0 之后 Jellyfin 删除了 /emby 路由、
// 关闭 legacy authorization，媒体库列表也改为 /Items?userId=…
// 协议差异收敛在 Protocol（路径、鉴权头、令牌参数名），
// 具体常量分别在 internal/emby 与 internal/jellyfin
//
// 鉴权按 Protocol 走：Emby 用 X-Emby-Token，Jellyfin 用 Authorization: MediaBrowser
// 401 时若有账号密码则重登一次并重试，且只重试一次，避免触发锁号
// 登录结果按 协议+server+账号+密码 缓存 24 小时、上限 500 条，并发请求共用同一次登录
package mediaapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"zviewer/backend/internal/netutil"
	"zviewer/backend/internal/store"
)

// 错误码，直接下发给前端
const (
	CodeRequestFailed      = "EMBY_REQUEST_FAILED"
	CodeTimeout            = "TIMEOUT"
	CodeUnreachable        = "UNREACHABLE"
	CodeLoginFailed        = "LOGIN_FAILED"
	CodeNoUser             = "NO_USER"
	CodeNoMediaSource      = "NO_MEDIA_SOURCE"
	CodeMissingCredentials = "MISSING_CREDENTIALS"
)

// upstreamHTTPClient 是媒体服务器请求专用客户端：
// 默认 Transport 的 MaxIdleConnsPerHost 只有 2，多版本/海报/字幕并发请求会反复握手
var upstreamHTTPClient = &http.Client{
	Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          128,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: time.Second,
	},
}

// defaultTimeout 是默认请求超时
const defaultTimeout = 10 * time.Second

// Error 是 Emby 系错误：Message 直接给用户看，Code 决定上层怎么分流
type Error struct {
	Message string
	Status  int
	Code    string
}

func (e *Error) Error() string { return e.Message }

// Item 是条目列表与 Views 的元素
// 可缺失字段用指针，直接声明 string 会让响应里出现 ""，前端的 ?? 默认值失效
type Item struct {
	ID                      string        `json:"Id"`
	Name                    *string       `json:"Name"`
	Type                    *string       `json:"Type"`
	IsFolder                *bool         `json:"IsFolder"`
	ChildCount              *int          `json:"ChildCount"`
	IsFile                  *bool         `json:"IsFile"`
	ProductionYear          *int          `json:"ProductionYear"`
	ImageTags               *ImageTags    `json:"ImageTags"`
	PrimaryImageAspectRatio *float64      `json:"PrimaryImageAspectRatio"`
	IndexNumber             *int          `json:"IndexNumber"`
	ParentIndexNumber       *int          `json:"ParentIndexNumber"`
	RunTimeTicks            *int64        `json:"RunTimeTicks"`
	MediaSources            []MediaSource `json:"MediaSources"`
	Path                    *string       `json:"Path"`
	RecursiveItemCount      *int          `json:"RecursiveItemCount"`
}

// ImageTags 是条目图片标签集合，只用到 Primary
type ImageTags struct {
	Primary string `json:"Primary"`
}

// MediaStream 是 MediaSources[].MediaStreams[] 的元素
type MediaStream struct {
	Index          int     `json:"Index"`
	Type           string  `json:"Type"` // Video / Audio / Subtitle
	Codec          *string `json:"Codec"`
	Language       string  `json:"Language"`
	Title          string  `json:"Title"`
	DisplayTitle   string  `json:"DisplayTitle"`
	IsExternal     *bool   `json:"IsExternal"`
	DeliveryMethod string  `json:"DeliveryMethod"`
	DeliveryURL    string  `json:"DeliveryUrl"`
	Height         *int    `json:"Height"`
}

// MediaSource 是同一部影片的一个版本
type MediaSource struct {
	ID                  string        `json:"Id"`
	Path                *string       `json:"Path"`
	Container           *string       `json:"Container"`
	Size                *int64        `json:"Size"`
	Name                *string       `json:"Name"`
	DirectPlayURL       string        `json:"DirectPlayUrl"`
	TranscodingURL      string        `json:"TranscodingUrl"`
	SupportsTranscoding *bool         `json:"SupportsTranscoding"`
	MediaStreams        []MediaStream `json:"MediaStreams"`
}

// LoginResult 是 authenticatebyname 的结果
type LoginResult struct {
	Token    string
	ServerID string
	UserID   string
	UserName string
}

// UserInfo 是 /Users/Me 的结果
type UserInfo struct {
	ID       string `json:"Id"`
	Name     string `json:"Name"`
	ServerID string `json:"ServerId"`
}

// ImageResult 是二进制响应（海报）
type ImageResult struct {
	Buffer      []byte
	ContentType string
}

// Client 是一个挂载连接上的客户端，可能被 resolve / proxy / 字幕并发使用
// token 会在 401 重登时被替换，读写都要持锁
type Client struct {
	BaseURL  string
	timeout  time.Duration
	username string
	password string
	proto    Protocol

	mu    sync.Mutex
	token string
}

// NewClientWithProtocol 构造客户端，serverURL 先补 scheme，裸地址会被 url.Parse
// 当成非法 scheme；协议必须显式传入
func NewClientWithProtocol(serverURL, token string, proto Protocol) *Client {
	base := netutil.NormalizeServerURLWithScheme(serverURL)
	if base == "" {
		base = "http://localhost:8096"
	}
	return &Client{BaseURL: base, token: token, timeout: defaultTimeout, proto: proto}
}

// Protocol 返回该客户端使用的上游协议
func (c *Client) Protocol() Protocol { return c.proto }

// WithCredentials 记录账号密码，用于 401 自动重登
func (c *Client) WithCredentials(username, password string) *Client {
	c.username = username
	c.password = password
	return c
}

// AccessToken 返回当前会话令牌，重登后会变
func (c *Client) AccessToken() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.token
}

func (c *Client) setToken(token string) {
	c.mu.Lock()
	c.token = token
	c.mu.Unlock()
}

// defaultEmbyClientName 是未设置 EMBY_CLIENT_NAME 时的默认客户端标识
// 部分私有服务器有客户端名白名单，可用该环境变量覆盖
const defaultEmbyClientName = "ZViewer"

// resolveClientName 归一化客户端标识：去空格、双引号（要拼进 Client="…"）、CR/LF（会造出非法请求头）
// 始终返回合法值
func resolveClientName(raw string) string {
	name := strings.NewReplacer(`"`, "", "\r", "", "\n", "").Replace(strings.TrimSpace(raw))
	if name == "" {
		return defaultEmbyClientName
	}
	return name
}

// authHeaderFromEnv 按 EMBY_CLIENT_NAME 构造客户端标识头
// 运行期只解析一次，环境变量属于部署配置
func authHeaderFromEnv() string {
	return buildAuthHeader(resolveClientName(os.Getenv("EMBY_CLIENT_NAME")))
}

// clientIdentity 是 MediaBrowser 客户端标识，Emby 放在 X-Emby-Authorization，
// Jellyfin 放在 Authorization，共用同一份值
// DeviceId 每个进程生成一次，每次请求换 ID 会让服务器的会话表膨胀
var clientIdentity = authHeaderFromEnv()

func buildAuthHeader(clientName string) string {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
	buf := make([]byte, 10)
	for i := range buf {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		if err != nil {
			buf[i] = '0'
			continue
		}
		buf[i] = alphabet[n.Int64()]
	}
	return `MediaBrowser Client="` + clientName + `", Device="Web Browser", DeviceId="zviewer-web-` +
		string(buf) + `", Version="1.0.0"`
}

// requestOptions 是一次请求的差异项
type requestOptions struct {
	method             string
	path               string
	deliveryURL        *url.URL
	query              []Query
	body               any
	useAuthQuery       bool   // GET 时把令牌放进 query（默认 true）
	responseType       string // "" | text | buffer
	sameOriginRedirect bool
	maxBytes           int64
}

// do 发起请求并按 responseType 解码
func (c *Client) do(
	ctx context.Context,
	opts requestOptions,
) ([]byte, string, error) {
	_, raw, contentType, err := c.doOnce(ctx, opts, false)
	return raw, contentType, err
}

func (c *Client) doOnce(
	ctx context.Context,
	opts requestOptions,
	retried bool,
) (requestOptions, []byte, string, error) {
	method := opts.method
	if method == "" {
		method = http.MethodGet
	}
	target := c.BaseURL + c.proto.Path(opts.path)
	var deliveryURL *url.URL
	if opts.deliveryURL != nil {
		copyURL := *opts.deliveryURL
		deliveryURL = &copyURL
		target = deliveryURL.String()
	}

	q := make([]Query, 0, len(opts.query)+1)
	q = append(q, opts.query...)
	token := c.AccessToken()
	if token != "" && method == http.MethodGet && opts.useAuthQuery {
		alreadyPresent := false
		if deliveryURL != nil {
			alreadyPresent = deliveryURL.Query().Has(c.proto.TokenQuery)
		}
		if !alreadyPresent {
			q = append(q, Query{c.proto.TokenQuery, token})
		}
	}
	if len(q) > 0 {
		if deliveryURL != nil {
			for _, pair := range q {
				if !deliveryURL.Query().Has(pair.Key) {
					if deliveryURL.RawQuery != "" {
						deliveryURL.RawQuery += "&"
					}
					deliveryURL.RawQuery += netutil.EncodeURIComponent(pair.Key) + "=" + netutil.EncodeURIComponent(pair.Value)
				}
			}
			target = deliveryURL.String()
		} else {
			var b strings.Builder
			b.WriteByte('?')
			for i, pair := range q {
				if i > 0 {
					b.WriteByte('&')
				}
				b.WriteString(netutil.EncodeURIComponent(pair.Key))
				b.WriteByte('=')
				b.WriteString(netutil.EncodeURIComponent(pair.Value))
			}
			target += b.String()
		}
	}

	var bodyReader io.Reader
	if opts.body != nil {
		encoded, err := json.Marshal(opts.body)
		if err != nil {
			return opts, nil, "", &Error{Message: c.proto.label() + " 请求体编码失败: " + err.Error(), Code: CodeUnreachable}
		}
		bodyReader = bytes.NewReader(encoded)
	}

	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, method, target, bodyReader)
	if err != nil {
		return opts, nil, "", &Error{Message: c.proto.label() + " 连接失败: " + err.Error(), Code: CodeUnreachable}
	}
	req.Header.Set("Accept", "application/json")
	c.proto.SetAuth(req, token)
	if opts.body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	client := upstreamHTTPClient
	if opts.sameOriginRedirect || opts.deliveryURL != nil {
		// 上游字幕 URL 不能借重定向越过同源限制或带出鉴权头
		restricted := *client
		restricted.CheckRedirect = func(next *http.Request, via []*http.Request) error {
			if !sameSubtitleOrigin(next.URL, req.URL) || next.URL.User != nil || len(via) > 10 {
				return errors.New("不允许的字幕重定向")
			}
			return nil
		}
		client = &restricted
	}
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return opts, nil, "", &Error{
				Message: fmt.Sprintf(c.proto.label()+" 请求超时（%dms）", c.timeout.Milliseconds()),
				Code:    CodeTimeout,
			}
		}
		if opts.sameOriginRedirect || opts.deliveryURL != nil {
			return opts, nil, "", &Error{Message: c.proto.label() + " 字幕连接失败", Code: CodeUnreachable}
		}
		return opts, nil, "", &Error{Message: c.proto.label() + " 连接失败: " + err.Error(), Code: CodeUnreachable}
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		if resp.StatusCode == http.StatusUnauthorized && !retried && c.username != "" && c.password != "" {
			io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			// 先丢陈旧登录缓存再重登，否则会拿回同一个失效 token
			// 只丢「缓存的正是当前 token」的那份，避免误删其他请求刚刷新的结果
			dropStaleLogin(c.proto, c.BaseURL, c.username, c.password, token)
			result, loginErr := LoginWithProtocol(ctx, c.proto, c.BaseURL, c.username, c.password)
			if loginErr != nil {
				return opts, nil, "", loginErr
			}
			c.setToken(result.Token)
			return c.doOnce(ctx, opts, true)
		}
		detail := ""
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var payload struct {
			Message string `json:"Message"`
			Error   struct {
				Message string `json:"message"`
			} `json:"Error"`
		}
		if json.Unmarshal(body, &payload) == nil {
			if payload.Message != "" {
				detail = payload.Message
			} else if payload.Error.Message != "" {
				detail = payload.Error.Message
			}
		}
		if detail == "" {
			detail = c.proto.label() + " 请求失败: " + strconv.Itoa(resp.StatusCode)
		}
		return opts, nil, "", &Error{Message: detail, Status: resp.StatusCode, Code: CodeRequestFailed}
	}

	if resp.StatusCode == http.StatusNoContent {
		return opts, nil, "", nil
	}
	var reader io.Reader = resp.Body
	if opts.maxBytes > 0 {
		reader = io.LimitReader(reader, opts.maxBytes+1)
	}
	body, err := io.ReadAll(reader)
	if err != nil {
		return opts, nil, "", &Error{Message: c.proto.label() + " 连接失败: " + err.Error(), Code: CodeUnreachable}
	}
	ct := resp.Header.Get("Content-Type")
	if opts.maxBytes > 0 && int64(len(body)) > opts.maxBytes {
		return opts, nil, "", &Error{Message: "字幕响应超过大小限制", Status: http.StatusRequestEntityTooLarge, Code: CodeRequestFailed}
	}
	if ct == "" && opts.responseType == "buffer" {
		ct = "image/jpeg"
	}
	return opts, body, ct, nil
}

// getJSON 发 GET 并解码 JSON
func (c *Client) getJSON(ctx context.Context, path string, query []Query, dst any) error {
	body, _, err := c.do(ctx, requestOptions{path: path, query: query})
	if err != nil {
		return err
	}
	return decode(body, dst)
}

func decode(body []byte, dst any) error {
	if dst == nil || len(body) == 0 {
		return nil
	}
	if err := json.Unmarshal(body, dst); err != nil {
		return &Error{Message: "服务器响应解析失败: " + err.Error(), Code: CodeRequestFailed}
	}
	return nil
}

// loginEntry 是一次登录的结果，done 让并发调用合并等待
type loginEntry struct {
	done   chan struct{}
	result *LoginResult
	err    error
	at     time.Time
}

var (
	loginMu    sync.Mutex
	loginCache = map[string]*loginEntry{}
)

const loginTTL = 24 * time.Hour

// loginKey 是 协议+server+账号+密码 的 sha256，仅进程内使用
// 协议名进键：同一地址被当作两种协议挂载时令牌不能互相顶掉
func loginKey(proto Protocol, server, username, password string) string {
	payload, _ := json.Marshal([]string{proto.Name, server, username, password})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

// LoginWithProtocol 账号密码登录，24h 缓存 + 并发单飞
func LoginWithProtocol(
	ctx context.Context,
	proto Protocol,
	serverURL, username, password string,
) (*LoginResult, error) {
	key := loginKey(proto, netutil.NormalizeServerURLWithScheme(serverURL), username, password)

	loginMu.Lock()
	if entry, ok := loginCache[key]; ok && time.Since(entry.at) < loginTTL {
		// 在途登录同样算命中，并发 authenticatebyname 会被 Emby 直接限流
		loginMu.Unlock()
		<-entry.done
		return entry.result, entry.err
	}
	entry := &loginEntry{done: make(chan struct{}), at: time.Now()}
	loginCache[key] = entry
	if len(loginCache) > 500 {
		// 超容量时淘汰任意一条旧项，Go 的 map 无序，取到的不是当前项即可
		for k := range loginCache {
			if k != key {
				delete(loginCache, k)
				break
			}
		}
	}
	loginMu.Unlock()

	result, err := performLogin(ctx, proto, serverURL, username, password)

	loginMu.Lock()
	entry.result, entry.err = result, err
	if err != nil {
		// 失败不缓存，否则一次网络抖动会让 24 小时内的重试全部直接失败
		delete(loginCache, key)
	}
	loginMu.Unlock()
	close(entry.done)
	return result, err
}

func performLogin(
	ctx context.Context,
	proto Protocol,
	serverURL, username, password string,
) (*LoginResult, error) {
	client := NewClientWithProtocol(serverURL, "", proto)
	var res struct {
		AccessToken string `json:"AccessToken"`
		ServerID    string `json:"ServerId"`
		User        *struct {
			ID   string `json:"Id"`
			Name string `json:"Name"`
		} `json:"User"`
	}
	body, _, err := client.do(ctx, requestOptions{
		method: http.MethodPost,
		path:   proto.Routes.Login,
		body:   map[string]string{"Username": username, "Pw": password},
	})
	if err != nil {
		return nil, err
	}
	if err := decode(body, &res); err != nil {
		return nil, err
	}
	if res.AccessToken == "" || res.User == nil || res.User.ID == "" {
		return nil, &Error{Message: proto.label() + " 登录失败：服务器未返回有效会话", Code: CodeLoginFailed}
	}
	return &LoginResult{
		Token:    res.AccessToken,
		ServerID: res.ServerID,
		UserID:   res.User.ID,
		UserName: res.User.Name,
	}, nil
}

// dropStaleLogin 丢弃「缓存的正是当前失效 token」的登录缓存
// 这是 401 重登生效的前提，否则 Login 会返回同一份陈旧结果
func dropStaleLogin(proto Protocol, serverURL, username, password, currentToken string) {
	key := loginKey(proto, netutil.NormalizeServerURLWithScheme(serverURL), username, password)

	for attempt := 0; attempt < 2; attempt++ {
		loginMu.Lock()
		entry, ok := loginCache[key]
		if !ok {
			loginMu.Unlock()
			return
		}
		if entry.result == nil && entry.done != nil {
			// 还在登录中，等它落地再判断
			done := entry.done
			loginMu.Unlock()
			<-done
			continue
		}
		if entry.result != nil && entry.result.Token == currentToken {
			delete(loginCache, key)
		}
		loginMu.Unlock()
		return
	}
}

// Me 取当前令牌对应的用户：先试 /Users/Me，再回退全量 /Users 取管理员
// 协议未声明 Me 路由时直接走回退，Emby 会把 "Me" 当 GUID 解析并返回 500
func (c *Client) Me(ctx context.Context) (*UserInfo, error) {
	if route := c.proto.Routes.Me; route != "" {
		var me UserInfo
		if err := c.getJSON(ctx, route, nil, &me); err == nil && me.ID != "" {
			return &me, nil
		}
	}
	var users []struct {
		ID       string `json:"Id"`
		Name     string `json:"Name"`
		ServerID string `json:"ServerId"`
		Policy   *struct {
			IsAdministrator bool `json:"IsAdministrator"`
		} `json:"Policy"`
	}
	if err := c.getJSON(ctx, c.proto.Routes.Users, nil, &users); err != nil {
		return nil, err
	}
	pick := -1
	for i, u := range users {
		if u.Policy != nil && u.Policy.IsAdministrator {
			pick = i
			break
		}
	}
	if pick < 0 && len(users) > 0 {
		pick = 0
	}
	if pick < 0 {
		return nil, &Error{Message: c.proto.label() + " 服务器无可用用户", Code: CodeNoUser}
	}
	return &UserInfo{ID: users[pick].ID, Name: users[pick].Name, ServerID: users[pick].ServerID}, nil
}

// fieldsForItems 是 Items 必须显式索取的字段，不写进 Fields 就不会返回
// 缺了它分集的 SxEy 标签与时长会缺失
const fieldsForItems = "ChildCount,MediaSources,Path,ProductionYear,PrimaryImageAspectRatio," +
	"IndexNumber,ParentIndexNumber,RunTimeTicks,RecursiveItemCount"

// UserViews 列出媒体库（媒体文件夹）
func (c *Client) UserViews(ctx context.Context, userID string) ([]Item, error) {
	var res struct {
		Items []Item `json:"Items"`
	}
	path, extra := c.proto.Routes.Views(userID)
	query := append(extra, Query{"Fields", "ChildCount"})
	if err := c.getJSON(ctx, path, query, &res); err != nil {
		return nil, err
	}
	if res.Items == nil {
		return []Item{}, nil
	}
	return res.Items, nil
}

// Items 列出某个条目的子项，parentID 为空时列出根
func (c *Client) Items(ctx context.Context, userID, parentID, includeItemTypes string) ([]Item, error) {
	path, extra := c.proto.Routes.Items(userID)
	query := make([]Query, 0, len(extra)+4)
	query = append(query, extra...)
	if parentID != "" {
		query = append(query, Query{"ParentId", parentID})
	}
	if includeItemTypes != "" {
		query = append(query, Query{"IncludeItemTypes", includeItemTypes})
	}
	query = append(query, Query{"Fields", fieldsForItems})
	if parentID == "" {
		query = append(query, Query{"Recursive", "false"})
	}
	var res struct {
		Items            []Item `json:"Items"`
		TotalRecordCount int    `json:"TotalRecordCount"`
	}
	if err := c.getJSON(ctx, path, query, &res); err != nil {
		return nil, err
	}
	if res.Items == nil {
		return []Item{}, nil
	}
	return res.Items, nil
}

// Search 递归搜索条目
func (c *Client) Search(ctx context.Context, userID, term string) ([]Item, error) {
	var res struct {
		Items []Item `json:"Items"`
	}
	path, extra := c.proto.Routes.Items(userID)
	query := make([]Query, 0, len(extra)+3)
	query = append(query, extra...)
	query = append(query,
		Query{"SearchTerm", term},
		Query{"Fields", fieldsForItems},
		Query{"Recursive", "true"},
	)
	if err := c.getJSON(ctx, path, query, &res); err != nil {
		return nil, err
	}
	if res.Items == nil {
		return []Item{}, nil
	}
	return res.Items, nil
}

// ItemImage 取条目主海报
func (c *Client) ItemImage(ctx context.Context, itemID, tag string, maxWidth int) (*ImageResult, error) {
	query := make([]Query, 0, 3)
	if maxWidth > 0 {
		query = append(query, Query{"maxWidth", strconv.Itoa(maxWidth)})
	}
	if tag != "" {
		query = append(query, Query{"tag", tag})
	}
	query = append(query, Query{"quality", "90"})
	path := c.proto.Routes.Image(itemID)
	body, contentType, err := c.do(ctx, requestOptions{
		path:         path,
		query:        query,
		responseType: "buffer",
	})
	if err != nil {
		return nil, err
	}
	return &ImageResult{Buffer: body, ContentType: contentType}, nil
}

// FindPosterChildren 找后代中带主海报的条目（文件夹海报回退用），竖版优先
// ImageTags 与实际图片可能不同步，取图 404 时继续试下一个，因此返回多个候选
func (c *Client) FindPosterChildren(ctx context.Context, userID, parentID string) ([]string, error) {
	var res struct {
		Items []Item `json:"Items"`
	}
	path, extra := c.proto.Routes.Items(userID)
	query := make([]Query, 0, len(extra)+6)
	query = append(query, extra...)
	query = append(query,
		Query{"ParentId", parentID},
		Query{"Recursive", "true"},
		Query{"Limit", "50"},
		Query{"Fields", "PrimaryImageAspectRatio"},
		Query{"SortBy", "SortName"},
		Query{"SortOrder", "Ascending"},
	)
	if err := c.getJSON(ctx, path, query, &res); err != nil {
		return nil, err
	}
	withPoster := make([]Item, 0, len(res.Items))
	for _, item := range res.Items {
		if item.ImageTags != nil && item.ImageTags.Primary != "" {
			withPoster = append(withPoster, item)
		}
	}
	portrait := make([]Item, 0, len(withPoster))
	landscape := make([]Item, 0, len(withPoster))
	for _, item := range withPoster {
		ratio := 1.0
		if item.PrimaryImageAspectRatio != nil {
			ratio = *item.PrimaryImageAspectRatio
		}
		if ratio < 0.9 {
			portrait = append(portrait, item)
		} else {
			landscape = append(landscape, item)
		}
	}
	ordered := append(portrait, landscape...)
	if len(ordered) > 5 {
		ordered = ordered[:5]
	}
	ids := make([]string, 0, len(ordered))
	for _, item := range ordered {
		ids = append(ids, item.ID)
	}
	return ids, nil
}

// PlaybackInfo 取播放信息，MediaSources 含多版本
func (c *Client) PlaybackInfo(ctx context.Context, itemID, userID string) ([]MediaSource, error) {
	var res struct {
		MediaSources []MediaSource `json:"MediaSources"`
	}
	path := c.proto.Routes.PlaybackInfo(itemID)
	body, _, err := c.do(ctx, requestOptions{
		method: http.MethodPost,
		path:   path,
		query:  []Query{{"UserId", userID}, {"reqformat", "json"}},
		body:   struct{}{},
	})
	if err != nil {
		return nil, err
	}
	if err := decode(body, &res); err != nil {
		return nil, err
	}
	if len(res.MediaSources) == 0 {
		return nil, &Error{Message: c.proto.label() + " 未返回可用媒体源", Code: CodeNoMediaSource}
	}
	return res.MediaSources, nil
}

// SubtitleContent 取字幕轨道内容，Emby 会把内嵌字幕转封装成对应格式
func (c *Client) SubtitleContent(
	ctx context.Context,
	itemID, mediaSourceID string,
	index int,
	ext string,
) (string, error) {
	path := c.proto.Routes.Subtitles(itemID, mediaSourceID, index, ext)
	return c.subtitleAtPath(ctx, path)
}

// SubtitleContentFromStart 走带起始时间参数的字幕路由，部分服务器只注册这一种
func (c *Client) SubtitleContentFromStart(ctx context.Context, itemID, mediaSourceID string, index int, ext string) (string, error) {
	path := c.proto.Routes.Subtitles(itemID, mediaSourceID, index, ext)
	return c.subtitleAtPath(ctx, strings.Replace(path, "/Stream.", "/0/Stream.", 1))
}

const maxSubtitleResponseBytes = 4 * 1024 * 1024

func (c *Client) subtitleAtPath(ctx context.Context, path string) (string, error) {
	body, _, err := c.do(ctx, requestOptions{path: path, responseType: "text", sameOriginRedirect: true, maxBytes: maxSubtitleResponseBytes})
	return string(body), err
}

func sameSubtitleOrigin(a, b *url.URL) bool {
	return strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

// SubtitleByDeliveryURL 使用上游提供的字幕地址，原样保留 query
func (c *Client) SubtitleByDeliveryURL(ctx context.Context, deliveryURL string) (string, error) {
	u, err := url.Parse(deliveryURL)
	base, baseErr := url.Parse(c.BaseURL)
	if err != nil || baseErr != nil || u.User != nil || u.Opaque != "" {
		return "", errors.New("无效的字幕地址")
	}
	if u.IsAbs() {
		if !sameSubtitleOrigin(u, base) {
			return "", errors.New("字幕地址必须与媒体服务器同源")
		}
	} else {
		if !strings.HasPrefix(deliveryURL, "/") || strings.HasPrefix(deliveryURL, "//") {
			return "", errors.New("无效的相对字幕地址")
		}
		u.Scheme, u.Host = base.Scheme, base.Host
		basePath := strings.TrimSuffix(base.EscapedPath(), "/")
		rel := u.EscapedPath()
		if basePath != "" && (rel == basePath || strings.HasPrefix(rel, basePath+"/")) {
			rel = strings.TrimPrefix(rel, basePath)
		}
		if prefix := c.proto.PathPrefix; prefix != "" && rel != prefix && !strings.HasPrefix(rel, prefix+"/") {
			rel = prefix + rel
		}
		u.RawPath = basePath + rel
		u.Path, _ = url.PathUnescape(u.RawPath)
	}
	body, contentType, err := c.do(ctx, requestOptions{deliveryURL: u, responseType: "text", maxBytes: maxSubtitleResponseBytes})
	if err != nil {
		return "", err
	}
	content := string(body)
	trimmed := strings.TrimLeftFunc(content, func(r rune) bool { return unicode.IsSpace(r) || r == '\ufeff' })
	start := strings.ToLower(trimmed[:min(len(trimmed), len("<!doctype html"))])
	if trimmed == "" || strings.Contains(strings.ToLower(contentType), "text/html") ||
		strings.HasPrefix(start, "<!doctype html") || strings.HasPrefix(start, "<html") {
		return "", errors.New("字幕地址未返回有效字幕内容")
	}
	return content, nil
}

// Session 是一次已鉴权的挂载会话
type Session struct {
	Client *Client
	UserID string
}

// Token 返回当前令牌，401 重登后会自动更新
func (s *Session) Token() string { return s.Client.AccessToken() }

// NewFromMountWithProtocol 按挂载记录构造客户端，优先 API Key，否则账号密码登录
// 登录结果有 24h 缓存
func NewFromMountWithProtocol(mount *store.Mount, proto Protocol) (*Client, error) {
	client, _, err := clientFromMount(context.Background(), mount, proto)
	return client, err
}

// clientFromMount 构造客户端并返回登录拿到的 userId
// API Key 模式没有登录过程，第二个返回值为空
func clientFromMount(
	ctx context.Context,
	mount *store.Mount,
	proto Protocol,
) (*Client, string, error) {
	serverURL := ""
	if mount.ServerURL != nil {
		serverURL = *mount.ServerURL
	}
	if mount.APIKey != nil && *mount.APIKey != "" {
		return NewClientWithProtocol(serverURL, *mount.APIKey, proto), "", nil
	}
	if mount.Username != nil && *mount.Username != "" && mount.Password != nil && *mount.Password != "" {
		result, err := LoginWithProtocol(ctx, proto, serverURL, *mount.Username, *mount.Password)
		if err != nil {
			return nil, "", err
		}
		return NewClientWithProtocol(serverURL, result.Token, proto).
			WithCredentials(*mount.Username, *mount.Password), result.UserID, nil
	}
	return nil, "", &Error{
		Message: proto.label() + " 挂载缺少 API Key 或账号密码",
		Code:    CodeMissingCredentials,
	}
}

// ResolveSessionWithProtocol 解析挂载会话（token + userId），userId 按代价从低到高取：
//
//	库里存的 embyUserId，任何认证方式都直接用，省一次往返
//	账号密码登录结果里的 User.Id，结果已缓存
//	/Users/Me，仅用于「API Key 且库里没有 userId」的存量数据
//
// 不能退化成优先 /Users/Me：Emby 没有该端点会返回 500，
// 而 /Users 需要 ManageServer 权限，普通观影账号会 403
func ResolveSessionWithProtocol(
	ctx context.Context,
	mount *store.Mount,
	proto Protocol,
) (*Session, error) {
	client, loginUserID, err := clientFromMount(ctx, mount, proto)
	if err != nil {
		return nil, err
	}
	if mount.EmbyUserID != nil && *mount.EmbyUserID != "" {
		return &Session{Client: client, UserID: *mount.EmbyUserID}, nil
	}
	if loginUserID != "" {
		return &Session{Client: client, UserID: loginUserID}, nil
	}
	me, err := client.Me(ctx)
	if err != nil {
		return nil, err
	}
	return &Session{Client: client, UserID: me.ID}, nil
}
