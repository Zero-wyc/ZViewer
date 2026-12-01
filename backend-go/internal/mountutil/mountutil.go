// Package mountutil 收编各挂载类型（webdav/ftp/emby/jellyfin/openlist）共用的
// 凭证与直链处理
package mountutil

import (
	"context"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"zviewer/backend/internal/netutil"
	"zviewer/backend/internal/store"
)

// httpsProbeTimeout 是 HTTPS 能力探测的超时（5s）
const httpsProbeTimeout = 5 * time.Second

// probeClient 用于 HTTPS 能力探测。
//
// 保留证书校验：自签名证书按「不支持 HTTPS」处理，避免把 http 直链升级成
// 浏览器连不上的 https 地址，直链模式下播放器会直接报源不可用
var probeClient = &http.Client{
	Timeout: httpsProbeTimeout,
}

// ResolveDirectLinkWithInternalCheck 对内网地址强制关闭直链。
//
// 浏览器无法直连 192.168/10.x/127.0.0.1 这类地址，直链模式在内网源上播不动，
// 保存时必须改成服务器中转
func ResolveDirectLinkWithInternalCheck(serverURL string, directLink bool) bool {
	if directLink && netutil.IsInternalServerURL(serverURL) {
		return false
	}
	return directLink
}

// ProbeHTTPSCapability 探测源站的 HTTPS 直连能力。
//
// nil 表示不适用（非 http/https 协议，如 ftp://）。对 https:// 同端口地址发 HEAD：
// 任何 HTTP 响应（2xx-5xx，含 401/404）都说明 TLS 握手成功，返回 true；
// TLS/网络错误返回 false
func ProbeHTTPSCapability(ctx context.Context, serverURL string) *bool {
	u, err := url.Parse(strings.TrimSpace(serverURL))
	if err != nil || u.Host == "" {
		return nil
	}
	if u.Scheme == "https" {
		v := true
		return &v
	}
	if u.Scheme != "http" {
		return nil
	}

	// 直接把 "http://" 换成 "https://"，保留 path
	httpsURL := "https://" + strings.TrimPrefix(strings.TrimSpace(serverURL), "http://")
	reqCtx, cancel := context.WithTimeout(ctx, httpsProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodHead, httpsURL, nil)
	if err != nil {
		v := false
		return &v
	}
	req.Header.Set("User-Agent", "ZViewer-HttpsProbe")
	resp, err := probeClient.Do(req)
	if err != nil {
		v := false
		return &v
	}
	defer resp.Body.Close()
	v := resp.StatusCode >= 200 && resp.StatusCode < 600
	return &v
}

// MaybeUpgradeDirectURL 把 http 直链升级为 https（挂载探测通过时调用）
func MaybeUpgradeDirectURL(directURL string, httpsDirect *bool) string {
	if httpsDirect == nil || !*httpsDirect {
		return directURL
	}
	u, err := url.Parse(directURL)
	if err != nil || u.Scheme != "http" {
		return directURL
	}
	u.Scheme = "https"
	return u.String()
}

// httpsCacheEntry 是 https 端点活性探测结果，按 host 缓存 60s。
//
// 否则每次解析直链都要现场 HEAD 探测（最多 5s），起播前白等；源站 TLS 状态
// 变化最多延迟 60s 感知，缓存命中不再重复写库
type httpsCacheEntry struct {
	alive bool
	at    time.Time
}

var (
	httpsLivenessMu    sync.Mutex
	httpsLivenessCache = map[string]httpsCacheEntry{}
)

const httpsLivenessTTL = time.Minute

func probeHostAlive(ctx context.Context, host string) bool {
	httpsLivenessMu.Lock()
	if e, ok := httpsLivenessCache[host]; ok && time.Since(e.at) < httpsLivenessTTL {
		httpsLivenessMu.Unlock()
		return e.alive
	}
	httpsLivenessMu.Unlock()

	alive := false
	reqCtx, cancel := context.WithTimeout(ctx, httpsProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodHead, "https://"+host, nil)
	if err == nil {
		req.Header.Set("User-Agent", "ZViewer-HttpsProbe")
		if resp, doErr := probeClient.Do(req); doErr == nil {
			alive = resp.StatusCode >= 200 && resp.StatusCode < 600
			resp.Body.Close()
		}
	}

	httpsLivenessMu.Lock()
	if len(httpsLivenessCache) > 500 {
		httpsLivenessCache = map[string]httpsCacheEntry{}
	}
	httpsLivenessCache[host] = httpsCacheEntry{alive: alive, at: time.Now()}
	httpsLivenessMu.Unlock()
	return alive
}

// EnsureHTTPSProbe 确保 httpsDirect 已探测（幂等）：有缓存值直接用，没有就现场
// 探测一次并写回，写回失败不影响返回值
func EnsureHTTPSProbe(ctx context.Context, mounts *store.Mounts, mount *store.Mount) *bool {
	if mount.HttpsDirect != nil {
		return mount.HttpsDirect
	}
	if mount.ServerURL == nil || *mount.ServerURL == "" {
		return nil
	}
	result := ProbeHTTPSCapability(ctx, *mount.ServerURL)
	mount.HttpsDirect = result
	if mounts != nil {
		if err := mounts.SaveHTTPSDirect(ctx, mount.ID, result); err != nil {
			log.Printf("[mount-utils] 写回 HTTPS 探测结果失败: %v", err)
		}
	}
	return result
}

// UpgradeDirectURLValidated 带现场校验地升级直链协议。
//
// httpsDirect 是配置期一次性探测的持久缓存，源站环境变化（拆反向代理、DDNS
// 改指、证书移除）不会让它失效；盲信陈旧的 true 会把 http 直链升级成浏览器
// 连不上的 https 地址，而直链模式没有回退路径。所以升级前现场再探一次，
// 失败即判定缓存陈旧、写回 false 并返回 http 直链
func UpgradeDirectURLValidated(
	ctx context.Context,
	mounts *store.Mounts,
	mount *store.Mount,
	directURL string,
) string {
	httpsDirect := EnsureHTTPSProbe(ctx, mounts, mount)
	if httpsDirect == nil || !*httpsDirect {
		return directURL
	}
	u, err := url.Parse(directURL)
	if err != nil || u.Scheme != "http" {
		return directURL
	}
	alive := probeHostAlive(ctx, u.Host)
	if !alive {
		log.Printf("[mount-utils] httpsDirect 缓存已陈旧（%s 当前 TLS 握手失败），改写为 false 并返回 http 直链", u.Host)
		falseValue := false
		mount.HttpsDirect = &falseValue
		if mounts != nil {
			if err := mounts.SaveHTTPSDirect(ctx, mount.ID, &falseValue); err != nil {
				log.Printf("[mount-utils] 写回 httpsDirect 失败: %v", err)
			}
		}
		return directURL
	}
	return MaybeUpgradeDirectURL(directURL, httpsDirect)
}

// ProbeForMountSave 在挂载保存时探测 HTTPS 能力，返回需要提示给用户的 warning。
//
// 直链模式 + http 源：同步探测（阻塞至多 5s），源站不支持 TLS 时提示用户配置
// HTTPS 或改服务器中转；其余组合异步探测，不阻塞保存
func ProbeForMountSave(ctx context.Context, mounts *store.Mounts, mount *store.Mount) string {
	isHTTPSource := mount.ServerURL != nil && strings.HasPrefix(*mount.ServerURL, "http://")
	if mount.DirectLink && isHTTPSource {
		probe := mount.HttpsDirect
		if probe == nil {
			probe = ProbeHTTPSCapability(ctx, *mount.ServerURL)
		}
		mount.HttpsDirect = probe
		if mounts != nil {
			if err := mounts.SaveHTTPSDirect(ctx, mount.ID, probe); err != nil {
				log.Printf("[mount-utils] 写回 HTTPS 探测结果失败: %v", err)
			}
		}
		if probe != nil && !*probe {
			host := *mount.ServerURL
			if u, err := url.Parse(*mount.ServerURL); err == nil {
				host = u.Host
			}
			return "挂载源站不支持 HTTPS（" + host + "），HTTPS 页面下直链将无法播放。请为源站配置 HTTPS（如反向代理）后重新保存，或改为服务器中转模式"
		}
		return ""
	}
	if isHTTPSource {
		// 必须用后台 context：请求结束后 r.Context() 立即取消，探测会全部
		// 变成 ctx canceled
		serverURL := *mount.ServerURL
		mountID := mount.ID
		go func() {
			bg, cancel := context.WithTimeout(context.Background(), httpsProbeTimeout+time.Second)
			defer cancel()
			result := ProbeHTTPSCapability(bg, serverURL)
			if result == nil || mounts == nil {
				return
			}
			_ = mounts.SaveHTTPSDirect(bg, mountID, result)
		}()
	}
	return ""
}
