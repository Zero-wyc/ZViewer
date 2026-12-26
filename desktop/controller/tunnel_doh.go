package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Cloudflare 临时域名刚创建时首次解析常先拿到 NXDOMAIN，Windows DNS 客户端会按
// 否定缓存保留几分钟，之后记录已下发系统解析仍报 no such host（探测全部失败、
// 刷新出来的新域名又踩同一个坑）。所以探测直连时直接用 DoH JSON 接口解析，
// 只缓存成功结果，绕开系统负缓存。

var tunnelDoHEndpoints = []string{
	"https://dns.alidns.com/resolve",
	"https://cloudflare-dns.com/dns-query",
}

var tunnelDoHTimeout = 2 * time.Second
var tunnelDNSPositiveTTL = 30 * time.Second

var tunnelDoHClient = &http.Client{
	Timeout: tunnelDoHTimeout,
	Transport: &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DisableKeepAlives:   true,
		TLSHandshakeTimeout: tunnelDoHTimeout,
	},
}

type tunnelDNSCacheEntry struct {
	ips     []net.IP
	expires time.Time
}

var tunnelDNSCache = struct {
	sync.Mutex
	m map[string]tunnelDNSCacheEntry
}{m: map[string]tunnelDNSCacheEntry{}}

func queryTunnelDoH(ctx context.Context, endpoint, host string) ([]net.IP, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"?name="+url.QueryEscape(host)+"&type=A", nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Accept", "application/dns-json")
	response, err := tunnelDoHClient.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("DoH 返回 HTTP %d", response.StatusCode)
	}
	if response.Header.Get("Content-Type") == "application/dns-message" {
		return nil, errors.New("DoH 返回了 DNS 二进制而不是 JSON")
	}
	var payload struct {
		Status int `json:"Status"`
		Answer []struct {
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&payload); err != nil {
		return nil, err
	}
	if payload.Status != 0 {
		return nil, fmt.Errorf("DoH 返回状态码 %d", payload.Status)
	}
	var ips []net.IP
	for _, answer := range payload.Answer {
		if answer.Type == 1 {
			if ip := net.ParseIP(answer.Data).To4(); ip != nil {
				ips = append(ips, ip)
			}
		}
	}
	return ips, nil
}

// resolveTunnelIPv4 并发查询全部 DoH JSON 端点，把各自的 A 记录去重合并；任一
// 端点拿到结果即可用，不会被慢端点或限流端点拖住，结果缓存 30s。全部端点都
// 没拿到 IP 时：有端点明确应答但没有 A 记录则直接报错（系统同样解析不到，还
// 可能被负缓存）；只有所有端点都请求失败才退回系统解析。
func resolveTunnelIPv4(ctx context.Context, host string) ([]net.IP, error) {
	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if host == "" {
		return nil, errors.New("空主机名")
	}
	if ip := net.ParseIP(host); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			return []net.IP{v4}, nil
		}
		return nil, fmt.Errorf("不支持 IPv6 目标 %s", host)
	}
	if host == "localhost" {
		return []net.IP{net.IPv4(127, 0, 0, 1)}, nil
	}
	tunnelDNSCache.Lock()
	if entry, ok := tunnelDNSCache.m[host]; ok && time.Now().Before(entry.expires) {
		ips := append([]net.IP(nil), entry.ips...)
		tunnelDNSCache.Unlock()
		return ips, nil
	}
	tunnelDNSCache.Unlock()
	ctx, cancel := context.WithTimeout(ctx, tunnelDoHTimeout)
	defer cancel()

	endpoints := append([]string(nil), tunnelDoHEndpoints...)
	type dohResult struct {
		ips []net.IP
		err error
	}
	results := make([]dohResult, len(endpoints))
	var wg sync.WaitGroup
	for i, endpoint := range endpoints {
		wg.Add(1)
		go func(i int, endpoint string) {
			defer wg.Done()
			ips, err := queryTunnelDoH(ctx, endpoint, host)
			results[i] = dohResult{ips: ips, err: err}
		}(i, endpoint)
	}
	wg.Wait()

	var merged []net.IP
	seen := make(map[string]struct{})
	var errs []error
	answered := false
	for i, result := range results {
		if result.err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", endpoints[i], result.err))
			continue
		}
		answered = true
		for _, ip := range result.ips {
			key := ip.String()
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			merged = append(merged, ip)
		}
	}
	if len(merged) > 0 {
		if tunnelDNSPositiveTTL > 0 {
			tunnelDNSCache.Lock()
			tunnelDNSCache.m[host] = tunnelDNSCacheEntry{ips: append([]net.IP(nil), merged...), expires: time.Now().Add(tunnelDNSPositiveTTL)}
			tunnelDNSCache.Unlock()
		}
		return merged, nil
	}
	if answered {
		return nil, fmt.Errorf("公网域名 %s 尚未下发 A 记录", host)
	}
	// DoH 端点本身都不可用（网络受限/代理拦截）才退回系统解析。
	addrs, err := net.DefaultResolver.LookupIP(ctx, "ip4", host)
	if err != nil {
		if len(errs) > 0 {
			return nil, fmt.Errorf("公网域名解析失败：%v；系统解析：%w", errors.Join(errs...), err)
		}
		return nil, err
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, addr := range addrs {
		if v4 := addr.To4(); v4 != nil {
			ips = append(ips, v4)
		}
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("公网域名 %s 没有 IPv4 记录", host)
	}
	return ips, nil
}
