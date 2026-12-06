//go:build integration

package proxy

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"zviewer/backend/internal/netproxy"
	"zviewer/backend/internal/twitch"
)

// TestTwitchCDNVODDirectChain 验证「本机没有任何代理」时后端能否拉通
// Twitch 往期直播的 主清单 → 子清单 → 分片。
//
// 现场：系统 DNS 给 Twitch VOD 的 CloudFront 域名返回的地址全部被 RST，
// 而 DoH 给出的那组里可用。这条测试刻意用 Proxy:nil 的 transport，
// 只保留 dialTwitchCDN 的解析与重试逻辑，等价于关掉 Clash 的服务器出口。
func TestTwitchCDNVODDirectChain(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()

	c := twitch.New()
	vods, err := c.ListVODs(ctx, "riotgames", 1)
	if err != nil || len(vods) == 0 {
		t.Skipf("取不到频道录播列表: %v", err)
	}
	res, err := c.ResolveVOD(ctx, vods[0].ID)
	if err != nil {
		t.Skipf("解析录播失败: %v", err)
	}
	t.Logf("VOD=%s 时长=%ds 清晰度=%v", vods[0].ID, vods[0].LengthSeconds, res.Qualities)
	t.Logf("已登记的 CDN 主机: %s", strings.Join(netproxy.KnownTwitchCDNHosts(), ","))

	direct := &http.Client{
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			Proxy:             nil,
			ForceAttemptHTTP2: false,
			DialTLSContext:    dialTwitchCDN,
		},
	}

	fetch := func(raw, what string) string {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
		if err != nil {
			t.Fatalf("%s 构造请求失败: %v", what, err)
		}
		req.Header.Set("User-Agent", DefaultProxyUA)
		resp, err := direct.Do(req)
		if err != nil {
			t.Fatalf("%s 直连失败: %v", what, err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s 返回 HTTP %d", what, resp.StatusCode)
		}
		t.Logf("%s OK %d 字节", what, len(body))
		return string(body)
	}

	master := fetch(res.VideoURL, "主清单")

	var variant string
	for _, line := range strings.Split(master, "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#") {
			variant = line
			break
		}
	}
	if variant == "" {
		t.Fatal("主清单里没有变体")
	}
	t.Logf("子清单: %s", variant)
	sub := fetch(variant, "子清单")

	base := variant[:strings.LastIndex(variant, "/")+1]
	for _, line := range strings.Split(sub, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		seg := line
		if !strings.HasPrefix(seg, "http") {
			seg = base + seg
		}
		fetch(seg, "分片")
		return
	}
	t.Fatal("子清单里没有分片")
}
