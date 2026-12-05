//go:build integration

package proxy

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"zviewer/backend/internal/twitch"
)

// TestPublicClientTwitchChain 验证后端媒体代理实际使用的 publicClient
// 能否拉通 Twitch 的 主清单 → 子清单 → 分片。
//
// 它走的是「系统 DNS + SSRF 校验」那条路，与域前置 client 不同，
// 所以能暴露「解析没问题、代理拉流却失败」这类只在播放阶段出现的问题。
func TestPublicClientTwitchChain(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	c := twitch.New()
	usherURL, login := "", ""
	for _, l := range []string{"ibai", "xqc", "tarik", "loltyler1", "riotgames", "shroud", "summit1g", "jynxzi"} {
		res, err := c.ResolveLive(ctx, l)
		if err != nil {
			t.Logf("%-12s -> %v", l, err)
			continue
		}
		if !res.Channel.Live {
			continue
		}
		usherURL, login = res.VideoURL, l
		break
	}
	if usherURL == "" {
		t.Skip("候选频道都没开播")
	}
	t.Logf("频道=%s", login)

	fetch := func(raw string) ([]byte, http.Header) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
		if err != nil {
			t.Fatalf("构造请求失败: %v", err)
		}
		req.Header.Set("User-Agent", DefaultProxyUA)
		resp, err := publicClient.Do(req)
		if err != nil {
			short := raw
			if len(short) > 100 {
				short = short[:100]
			}
			t.Fatalf("请求失败 %s: %v", short, err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("HTTP %d (%d 字节): %s", resp.StatusCode, len(body), raw[:min(100, len(raw))])
		}
		return body, resp.Header
	}

	master, mh := fetch(usherURL)
	t.Logf("主清单 %d 字节 Content-Type=%q", len(master), mh.Get("Content-Type"))

	var variant string
	lines := strings.Split(string(master), "\n")
	for i, l := range lines {
		if strings.HasPrefix(strings.TrimSpace(l), "#EXT-X-STREAM-INF") && i+1 < len(lines) {
			variant = strings.TrimSpace(lines[i+1])
			break
		}
	}
	if variant == "" {
		t.Fatal("主清单里没有变体")
	}

	media, vh := fetch(variant)
	t.Logf("子清单 %d 字节 Content-Type=%q", len(media), vh.Get("Content-Type"))

	var segRef string
	sc := bufio.NewScanner(strings.NewReader(string(media)))
	for sc.Scan() {
		l := strings.TrimSpace(sc.Text())
		if l != "" && !strings.HasPrefix(l, "#") {
			segRef = l
			break
		}
	}
	if segRef == "" {
		t.Fatal("子清单里没有分片")
	}
	vu, _ := url.Parse(variant)
	su, err := vu.Parse(segRef)
	if err != nil {
		t.Fatalf("分片 URL 解析失败: %v", err)
	}

	data, sh := fetch(su.String())
	t.Logf("分片 %d 字节 首字节=%#x Content-Type=%q", len(data), data[0], sh.Get("Content-Type"))
	if len(data) == 0 {
		t.Fatal("分片为空")
	}
	t.Logf(">>> 后端代理链路打通（系统 DNS 直连）")
}
