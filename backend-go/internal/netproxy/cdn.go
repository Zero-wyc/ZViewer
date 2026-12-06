// Twitch 媒体 CDN 的域名登记与 DoH 解析。
//
// 背景：Twitch 的取流链路分三段，被墙范围并不一致（实测 2026-12）：
//   - gql.twitch.tv        SNI 被阻断 → 由 fronting.go 的域前置解决；
//   - usher.ttvnw.net      可直连，主清单正常；
//   - 子清单与分片        落在 *.ttvnw.net（直播）或 Twitch 的 CloudFront
//     distribution（往期直播），域名能被系统 DNS 解析，但拿到的地址
//     经常整段不可用（连接被 RST / 黑洞）。
//
// 最要命的是最后一段：系统 DNS 给出的 IP 全是坏地址，而 DoH 能拿到可用
// 的那一组，两者在同一网络下并存。所以媒体出站不能只信系统 DNS。
//
// 这里只负责两件事：判断某个 host 是不是 Twitch 媒体 CDN、用 DoH 拿到它的
// 全部 A 记录。多 IP 尝试与坏地址记忆留给 proxy 包，因为那里才知道
// 「SSRF 公网校验」与「有没有系统代理」。
package netproxy

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// twitchCDNSuffixes 是 Twitch 自有媒体域名后缀。
//
// ttvnw.net 覆盖 usher / playlist / 直播分片，jtvnw.net 覆盖静态资源，
// twitch.tv 覆盖视频边缘。三套口径一致，一起认。
var twitchCDNSuffixes = []string{"twitch.tv", "ttvnw.net", "jtvnw.net"}

// learnedCDNHosts 记录运行期从 Twitch 清单里学到的媒体主机。
//
// 往期直播的分片在 Twitch 的 CloudFront distribution 上（d2nvs31859zcd8.
// cloudfront.net 这类），域名既不在 twitch.tv 后缀里也无规律——硬编码列表
// 必然随 distribution 更换而失效。清单里出现的绝对 URL 一定就是这条流的
// 真实分片主机，学一次即可复用整个进程生命周期。
var learnedCDNHosts sync.Map

// learnedCDNHostLimit 防止清单异常时无限增长（真实分布只有个位数）。
const learnedCDNHostLimit = 256

var learnedCDNHostCount int

// RememberTwitchCDN 登记一个出现在 Twitch 清单里的媒体主机。
//
// 只接受主机名（不含端口）：调用方从清单 URL 里取 Hostname() 即可。
func RememberTwitchCDN(host string) {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || net.ParseIP(h) != nil {
		return
	}
	if IsTwitchCDN(h) {
		return
	}
	if _, dup := learnedCDNHosts.Load(h); dup {
		return
	}
	if learnedCDNHostCount >= learnedCDNHostLimit {
		return
	}
	learnedCDNHosts.Store(h, struct{}{})
	learnedCDNHostCount++
}

// ForgetTwitchCDN 清空学习表，仅测试使用。
func ForgetTwitchCDN() {
	learnedCDNHosts.Range(func(k, _ any) bool {
		learnedCDNHosts.Delete(k)
		return true
	})
	learnedCDNHostCount = 0
}

// KnownTwitchCDNHosts 返回运行期从清单里学到的媒体主机，供排障日志使用。
func KnownTwitchCDNHosts() []string {
	out := make([]string, 0, 8)
	learnedCDNHosts.Range(func(k, _ any) bool {
		if h, ok := k.(string); ok {
			out = append(out, h)
		}
		return true
	})
	return out
}

// IsTwitchCDN 判断 host 是否 Twitch 媒体 CDN。
//
// 命中后调用方应改用 DoH 解析，并在连接失败时尝试下一个地址。
func IsTwitchCDN(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" {
		return false
	}
	for _, suffix := range twitchCDNSuffixes {
		if h == suffix || strings.HasSuffix(h, "."+suffix) {
			return true
		}
	}
	_, ok := learnedCDNHosts.Load(h)
	return ok
}

// twitchMediaHostSuffixes 是「Twitch 媒体的宿主 CDN」后缀。
//
// 往期直播的子清单与分片放在 Twitch 的 CloudFront distribution 上
// （d2nvs31859zcd8.cloudfront.net 这类）。这里单列一份**只用于选路**的宽判定：
// 它不能并进 IsTwitchCDN，因为那个函数还决定「要不要把清单里的地址改写成
// 本机代理」——放宽到整个 cloudfront.net 会把非 Twitch 的 HLS 源也拉进代理。
var twitchMediaHostSuffixes = []string{"cloudfront.net"}

// IsTwitchMediaHost 判断 host 是否应当用 DoH 解析 + 多地址并发拨号。
//
// 比 IsTwitchCDN 宽：CloudFront distribution 在首次出现时学习表还是空的，
// 若按 IsTwitchCDN 选路就会退回系统 DNS，而系统 DNS 对这一批域名给的正是
// 整组被 RST 的地址（2026-12 实测）。
func IsTwitchMediaHost(host string) bool {
	if IsTwitchCDN(host) {
		return true
	}
	h := strings.ToLower(strings.TrimSpace(host))
	for _, suffix := range twitchMediaHostSuffixes {
		if h == suffix || strings.HasSuffix(h, "."+suffix) {
			return true
		}
	}
	return false
}

// cdnDoHClient 用于解析媒体主机的 DoH 客户端。
//
// 必须直连：媒体出站本身就是「用户没开代理」的场景，走代理反而解析不了。
var cdnDoHClient = &http.Client{Timeout: 6 * time.Second, Transport: &http.Transport{Proxy: nil}}

// cdnDoHCacheTTL 是 DoH 结果缓存时长。
//
// CDN 的 A 记录会漂移，但一次播放内（分片每秒数个）必须复用同批地址，
// 否则每秒打一次 DoH；5 分钟与 fronting.go 的映射域名缓存保持一致。
const cdnDoHCacheTTL = 5 * time.Minute

type cdnDoHEntry struct {
	ips    []string
	expire time.Time
}

var cdnDoHCache sync.Map

// ResolveCDNAll 用 DoH 解析 host 的全部 IPv4 地址，带进程内缓存。
//
// 返回的列表可能包含不可用地址（审查对不同边缘 IP 的策略不一致），
// 调用方必须逐个尝试，而不是只取第一个。
func ResolveCDNAll(ctx context.Context, host string) ([]string, error) {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" {
		return nil, fmt.Errorf("DoH 解析失败：主机名为空")
	}
	if v, ok := cdnDoHCache.Load(h); ok {
		if e, ok := v.(cdnDoHEntry); ok && time.Now().Before(e.expire) && len(e.ips) > 0 {
			return e.ips, nil
		}
	}

	endpoint := defaultDoHEndpoint
	reqURL := endpoint + "?name=" + url.QueryEscape(h) + "&type=A"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/dns-json")

	resp, err := cdnDoHClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("DoH 解析 %s 失败: %w", h, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<10))
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Answer []struct {
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("DoH 响应解析失败: %w", err)
	}

	ips := make([]string, 0, len(parsed.Answer))
	seen := make(map[string]bool, len(parsed.Answer))
	for _, a := range parsed.Answer {
		if a.Type != 1 || net.ParseIP(a.Data) == nil || strings.Count(a.Data, ".") != 3 {
			continue
		}
		if seen[a.Data] {
			continue
		}
		seen[a.Data] = true
		ips = append(ips, a.Data)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("DoH 未解析出 %s 的 A 记录", h)
	}
	cdnDoHCache.Store(h, cdnDoHEntry{ips: ips, expire: time.Now().Add(cdnDoHCacheTTL)})
	return ips, nil
}

// CollectCDNHosts 把清单文本里的全部绝对 URL 主机登记为 Twitch 媒体 CDN。
//
// 清单本身可能来自 usher（ttvnw.net），而子清单与分片在别的主机上；
// 逐个抽出来登记，后续分片请求就能命中 DoH 路径。
func CollectCDNHosts(manifest string) {
	for _, line := range strings.Split(manifest, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		for _, candidate := range extractManifestURLs(line) {
			if u, err := url.Parse(candidate); err == nil && u.Host != "" {
				RememberTwitchCDN(u.Hostname())
			}
		}
	}
}

// extractManifestURLs 取一条清单行里可能的 URL：裸 URI 行与 URI="…" 属性。
func extractManifestURLs(line string) []string {
	var out []string
	if !strings.HasPrefix(line, "#") {
		if strings.Contains(line, "://") {
			out = append(out, line)
		}
		return out
	}
	rest := line
	for {
		idx := strings.Index(rest, "URI=\"")
		if idx < 0 {
			return out
		}
		rest = rest[idx+len("URI=\""):]
		end := strings.Index(rest, "\"")
		if end < 0 {
			return out
		}
		if v := rest[:end]; strings.Contains(v, "://") {
			out = append(out, v)
		}
		rest = rest[end:]
	}
}
