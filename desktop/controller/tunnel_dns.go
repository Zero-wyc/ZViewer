package controller

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// DoH 探测解析：系统的 DNS Client 服务会按 SOA negative TTL 缓存 NXDOMAIN，
// Cloudflare 临时域名已经下发后本机仍可能继续拿到负缓存直到几分钟后。
// 公网 /health 探测改为通过 DoH 直接解析 A 记录（Amazon/AliDNS/DNSPod 国内可达），
// 解析成功后按 IP 直连并保留原来的 Host 与 TLS SNI，不缓存失败结果。
var tunnelDoHEndpoints = []string{
	"https://dns.alidns.com/dns-query",
	"https://doh.pub/dns-query",
}

var tunnelDoHTimeout = 2 * time.Second
var tunnelDNSPositiveTTL = 30 * time.Second

type tunnelDNSCacheEntry struct {
	ips     []net.IP
	expires time.Time
}

var tunnelDNSCache = struct {
	mu sync.Mutex
	m  map[string]tunnelDNSCacheEntry
}{m: map[string]tunnelDNSCacheEntry{}}

var tunnelDoHClient = &http.Client{
	Timeout: tunnelDoHTimeout,
	Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DisableKeepAlives:     true,
		TLSHandshakeTimeout:   tunnelDoHTimeout,
		ResponseHeaderTimeout: tunnelDoHTimeout,
		ForceAttemptHTTP2:     false,
	},
}

func buildTunnelDNSQuery(host string) (uint16, []byte, error) {
	var idBytes [2]byte
	if _, err := crand.Read(idBytes[:]); err != nil {
		return 0, nil, err
	}
	id := binary.BigEndian.Uint16(idBytes[:])
	name, err := dnsmessage.NewName(strings.TrimSuffix(host, ".") + ".")
	if err != nil {
		return 0, nil, err
	}
	builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{
		ID:               id,
		RecursionDesired: true,
	})
	builder.EnableCompression()
	if err := builder.StartQuestions(); err != nil {
		return 0, nil, err
	}
	if err := builder.Question(dnsmessage.Question{
		Name:  name,
		Type:  dnsmessage.TypeA,
		Class: dnsmessage.ClassINET,
	}); err != nil {
		return 0, nil, err
	}
	msg, err := builder.Finish()
	if err != nil {
		return 0, nil, err
	}
	return id, msg, nil
}

// parseTunnelDNSAnswers 解析 A 查询响应。nxdomain=true 表示权威否定（域名未下发）；
// 成功但没有 A 记录按 NODATA 处理，同样不算网络错误。
func parseTunnelDNSAnswers(msg []byte, wantID uint16) (ips []net.IP, nxdomain bool, err error) {
	var parser dnsmessage.Parser
	header, err := parser.Start(msg)
	if err != nil {
		return nil, false, err
	}
	if header.ID != wantID {
		return nil, false, errors.New("DoH 响应 ID 不匹配")
	}
	if header.RCode == dnsmessage.RCodeNameError {
		return nil, true, nil
	}
	if header.RCode != dnsmessage.RCodeSuccess {
		return nil, false, fmt.Errorf("DoH 返回错误码 %s", header.RCode)
	}
	if err := parser.SkipAllQuestions(); err != nil {
		return nil, false, err
	}
	for {
		answer, err := parser.AnswerHeader()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			break
		}
		if err != nil {
			return nil, false, err
		}
		if answer.Type == dnsmessage.TypeA && answer.Class == dnsmessage.ClassINET {
			resource, err := parser.AResource()
			if err != nil {
				return nil, false, err
			}
			ip := make(net.IP, net.IPv4len)
			copy(ip, resource.A[:])
			ips = append(ips, ip)
			continue
		}
		if err := parser.SkipAnswer(); err != nil {
			return nil, false, err
		}
	}
	return ips, false, nil
}

func tunnelDNSFailure(host, detail string, cause error) error {
	dnsErr := &net.DNSError{Err: detail, Name: host, IsNotFound: true}
	if cause != nil {
		return fmt.Errorf("公网域名解析失败：%w：%w（%v）", errTunnelDNSUnpublished, dnsErr, cause)
	}
	return fmt.Errorf("公网域名解析失败：%w：%w", errTunnelDNSUnpublished, dnsErr)
}

func queryTunnelDoH(ctx context.Context, endpoint, host string) ([]net.IP, bool, error) {
	id, query, err := buildTunnelDNSQuery(host)
	if err != nil {
		return nil, false, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(query))
	if err != nil {
		return nil, false, err
	}
	request.Header.Set("Content-Type", "application/dns-message")
	request.Header.Set("Accept", "application/dns-message")
	response, err := tunnelDoHClient.Do(request)
	if err != nil {
		return nil, false, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, false, fmt.Errorf("DoH HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	if err != nil {
		return nil, false, err
	}
	return parseTunnelDNSAnswers(body, id)
}

func cachedTunnelIPv4(host string) []net.IP {
	tunnelDNSCache.mu.Lock()
	defer tunnelDNSCache.mu.Unlock()
	entry, ok := tunnelDNSCache.m[host]
	if !ok || time.Now().After(entry.expires) {
		if ok {
			delete(tunnelDNSCache.m, host)
		}
		return nil
	}
	return append([]net.IP(nil), entry.ips...)
}

func cacheTunnelIPv4(host string, ips []net.IP) {
	if len(ips) == 0 || tunnelDNSPositiveTTL <= 0 {
		return
	}
	tunnelDNSCache.mu.Lock()
	tunnelDNSCache.m[host] = tunnelDNSCacheEntry{
		ips:     append([]net.IP(nil), ips...),
		expires: time.Now().Add(tunnelDNSPositiveTTL),
	}
	tunnelDNSCache.mu.Unlock()
}

// resolveTunnelIPv4 先走 DoH 绕开系统负缓存；DoH 全部不可用时退回系统解析。
// 解析失败统一包装为 errTunnelDNSUnpublished + *net.DNSError，供探测判定使用。
func resolveTunnelIPv4(parent context.Context, host string) ([]net.IP, error) {
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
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
	if cached := cachedTunnelIPv4(host); len(cached) > 0 {
		return cached, nil
	}
	ctx, cancel := context.WithTimeout(parent, tunnelDoHTimeout)
	defer cancel()
	var lastErr error
	for _, endpoint := range tunnelDoHEndpoints {
		ips, nxdomain, err := queryTunnelDoH(ctx, endpoint, host)
		if ctx.Err() != nil {
			return nil, parent.Err()
		}
		if err != nil {
			lastErr = err
			continue
		}
		if nxdomain {
			return nil, tunnelDNSFailure(host, "DoH NXDOMAIN", nil)
		}
		if len(ips) == 0 {
			return nil, tunnelDNSFailure(host, "DoH 返回无 A 记录", nil)
		}
		cacheTunnelIPv4(host, ips)
		return ips, nil
	}
	if err := parent.Err(); err != nil {
		return nil, err
	}
	addrs, err := net.DefaultResolver.LookupIP(parent, "ip4", host)
	if err != nil {
		if parent.Err() != nil {
			return nil, parent.Err()
		}
		if lastErr != nil {
			return nil, tunnelDNSFailure(host, "DoH 与系统解析均失败", fmt.Errorf("%v；系统：%w", lastErr, err))
		}
		return nil, tunnelDNSFailure(host, "系统解析失败", err)
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, addr := range addrs {
		if v4 := addr.To4(); v4 != nil {
			ips = append(ips, v4)
		}
	}
	if len(ips) == 0 {
		return nil, tunnelDNSFailure(host, "系统解析无 IPv4 地址", nil)
	}
	cacheTunnelIPv4(host, ips)
	return ips, nil
}

// dialTunnelContext 只对域名解析走 DoH 并固定 IPv4；IP 字面量保持原协议族，
// 避免 HTTP_PROXY 配成 IPv6 地址（如 [::1]:7890）时仍被强制 tcp4 拨号。
func dialTunnelContext(parent context.Context, dialer *net.Dialer, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return dialer.DialContext(parent, "tcp", addr)
	}
	if net.ParseIP(host) != nil || strings.EqualFold(host, "localhost") {
		return dialer.DialContext(parent, "tcp", addr)
	}
	ips, err := resolveTunnelIPv4(parent, host)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for _, ip := range ips {
		conn, err := dialer.DialContext(parent, "tcp4", net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
		if parent.Err() != nil {
			return nil, parent.Err()
		}
	}
	if lastErr == nil {
		lastErr = errors.New("解析结果为空")
	}
	return nil, lastErr
}
