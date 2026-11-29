package anisubs

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"zviewer/backend/internal/webfetch"
)

// 多订阅时 index 在每个订阅内都从 0 开始。不加订阅级后缀的话，
// css1/bt1 的同序号源会撞 id，buildProviders 的 seen 表让后者覆盖前者。
func TestBuildProvidersMultipleSubscriptionsKeepAllSources(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := "源A"
		if strings.HasSuffix(r.URL.Path, "bt1.json") {
			name = "源B"
		}
		fmt.Fprintf(w, `{"schemaVersion":2,"mediaSources":[{"factoryId":"web-selector","version":2,"arguments":{"name":%q,"searchConfig":{"searchUrl":"https://example.com/search?q={keyword}"}}}]}`, name)
	}))
	defer server.Close()
	restore := webfetch.SetTransport(http.DefaultTransport)
	defer restore()

	providers := buildProviders(context.Background(), []string{
		server.URL + "/css1.json",
		server.URL + "/bt1.json",
	})
	if len(providers) != 2 {
		t.Fatalf("两个订阅应保留 2 个源，实际 %d 个：%+v", len(providers), providers)
	}
	if providers[0].ID == providers[1].ID {
		t.Fatalf("两个订阅的源撞了同一个 id：%s", providers[0].ID)
	}
	if providers[0].Provider.Name() != "源A" || providers[1].Provider.Name() != "源B" {
		t.Fatalf("订阅互相覆盖：%+v", providers)
	}
	// provider 内部的 sourceID 也要是新 id，否则搜索结果里的 Source 对不上注册表。
	for _, provider := range providers {
		impl, ok := provider.Provider.(*webSelectorProvider)
		if !ok || impl.sourceID != provider.ID {
			t.Errorf("provider 内部 sourceID %q 与注册表 id %q 不一致", impl.sourceID, provider.ID)
		}
	}
}

// 只有一个订阅时必须保留历史 id：老影片的 sourceMeta.sourceId 靠它播放。
func TestBuildProvidersSingleSubscriptionKeepsLegacyID(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"schemaVersion":2,"mediaSources":[{"factoryId":"web-selector","version":2,"arguments":{"name":"源A","searchConfig":{"searchUrl":"https://example.com/search?q={keyword}"}}}]}`)
	}))
	defer server.Close()
	restore := webfetch.SetTransport(http.DefaultTransport)
	defer restore()

	providers := buildProviders(context.Background(), []string{server.URL + "/css1.json"})
	if len(providers) != 1 || providers[0].ID != "ani_subs_web-selector_0" {
		t.Fatalf("单订阅 id 应保持历史值：%+v", providers)
	}
}

// 多订阅加后缀后，老影片存的 ani_subs_<factory>_<index> 仍能找到源。
func TestGetFallsBackToLegacyID(t *testing.T) {
	service := &Service{
		settings: newTestSettings(t, `{}`),
		hash:     `{}`,
		providers: []builtProvider{
			{ID: "ani_subs_web-selector_0_" + subscriptionIDSuffix("css1"), Provider: NewWebSelectorProvider("legacy-a", "css1源", &SearchConfig{})},
			{ID: "ani_subs_web-selector_0_" + subscriptionIDSuffix("bt1"), Provider: NewWebSelectorProvider("legacy-b", "bt1源", &SearchConfig{})},
		},
		loaded: true,
	}
	provider := service.Get(context.Background(), "ani_subs_web-selector_0")
	if provider == nil {
		t.Fatal("老 id 应能回退找到 provider")
	}
	// 加后缀前同序号源是「后订阅覆盖先订阅」，回退也应取最后一个。
	if provider.Name() != "bt1源" {
		t.Fatalf("回退取到了错源：%s", provider.Name())
	}
	if service.Get(context.Background(), "ani_subs_rss_9") != nil {
		t.Fatal("未知 id 不应命中回退")
	}
}
