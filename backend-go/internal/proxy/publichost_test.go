package proxy

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

// 内网目标必须被拒：publicOnly 客户端放开代理后，内网校验从「拨号时」前移到
// 「决定走代理之前」，两条路径都不能漏。
func TestPublicIPsRejectsInternalHost(t *testing.T) {
	for _, host := range []string{
		"127.0.0.1",
		"localhost",
		"::1",
		"10.0.0.5",
		"192.168.1.1",
		"169.254.169.254",
		"[::1]",
	} {
		if _, err := publicIPs(context.Background(), host); err == nil {
			t.Fatalf("%s 应被判定为内网并拒绝", host)
		}
	}
}

// 不走代理时，代理决策根本不会触发，拨号层必须自己拦住内网。
func TestPublicClientDialRejectsInternalHost(t *testing.T) {
	transport := publicClient.Transport.(*http.Transport)
	if _, err := transport.DialContext(context.Background(), "tcp", "127.0.0.1:80"); err == nil {
		t.Fatal("拨号层应拒绝内网地址")
	}
}

// 走代理前必须先完成公网校验：否则代理侧的二次解析会绕过 SSRF 防护。
func TestPublicClientProxyChecksHostFirst(t *testing.T) {
	transport := publicClient.Transport.(*http.Transport)
	req, err := http.NewRequest("GET", "http://127.0.0.1:8080/stream.m3u8", nil)
	if err != nil {
		t.Fatal(err)
	}
	u, err := transport.Proxy(req)
	if err == nil && u != nil {
		t.Fatalf("内网目标不允许交给代理，实际拿到 %s", u)
	}
	if err != nil && !strings.Contains(err.Error(), "内网") {
		t.Fatalf("错误信息应说明内网拒绝，实际: %v", err)
	}
}

// 公网地址的解析结果要缓存：媒体分片每秒数个请求，不能每片打一次 DNS。
func TestPublicIPsCachesResult(t *testing.T) {
	const host = "example.com"
	addrs, err := publicIPs(context.Background(), host)
	if err != nil {
		t.Skipf("环境无法解析 %s，跳过缓存断言: %v", host, err)
	}
	if len(addrs) == 0 {
		t.Fatal("解析结果为空")
	}
	entry, ok := publicHostCache.Load(host)
	if !ok {
		t.Fatal("成功结果应写入缓存")
	}
	if e := entry.(publicHostEntry); len(e.addrs) != len(addrs) || time.Until(e.expire) <= 0 {
		t.Fatalf("缓存内容异常: %+v", e)
	}
	if ip := addrs[0].IP; ip.IsPrivate() || !ip.IsGlobalUnicast() {
		t.Fatalf("%s 解析出非公网地址 %s", host, ip)
	}
}
