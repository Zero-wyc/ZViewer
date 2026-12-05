package netproxy

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// TestDoHResolve 诊断 DoH 对关键域名的解析结果。
func TestDoHResolve(t *testing.T) {
	if testing.Short() {
		t.Skip("需要真实网络")
	}
	r := NewDoHResolver()
	for _, h := range []string{"gql.twitch.tv", "map.fastly.net", "usher.ttvnw.net"} {
		ip, err := r.Resolve(context.Background(), h)
		t.Logf("%-20s -> ip=%q err=%v", h, ip, err)
	}
}

// TestFrontingGQL 走真实网络验证域前置能拿到 Twitch GQL 响应。
//
// 依赖外网，CI 里用 -short 跳过；本地排查 SNI 阻断时跑它最快。
func TestFrontingGQL(t *testing.T) {
	if testing.Short() {
		t.Skip("需要真实网络")
	}
	transport := NewFrontingTransport(TwitchFrontingRules(), nil)
	client := &http.Client{Transport: transport, Timeout: 20 * time.Second}

	payload := `{"query":"query{user(login:\"shroud\"){id login displayName}}"}`
	req, err := http.NewRequest(http.MethodPost, "https://gql.twitch.tv/gql", strings.NewReader(payload))
	if err != nil {
		t.Fatalf("构造请求失败: %v", err)
	}
	req.Header.Set("Client-Id", "kimne78kx3ncx6brgo4mv6wki5h1ko")
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("域前置请求失败: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("期望 200，得到 %d: %s", resp.StatusCode, string(body))
	}
	var parsed struct {
		Data struct {
			User *struct {
				Login string `json:"login"`
			} `json:"user"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatalf("响应解析失败: %v", err)
	}
	if parsed.Data.User == nil || parsed.Data.User.Login != "shroud" {
		t.Fatalf("未拿到频道信息: %s", string(body))
	}
}

// TestFrontingNonRuleFallsBack 确认未命中规则的域名仍走 base，
// 不会被域前置 transport 误伤。
func TestFrontingNonRuleFallsBack(t *testing.T) {
	transport := NewFrontingTransport(TwitchFrontingRules(), http.DefaultTransport)
	req, _ := http.NewRequest(http.MethodGet, "http://example.invalid/", nil)
	if _, ok := transport.routes["example.invalid"]; ok {
		t.Fatal("example.invalid 不该命中域前置规则")
	}
	_ = req
}
