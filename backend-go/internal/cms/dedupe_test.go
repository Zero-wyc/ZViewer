package cms

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

// 官方地址与镜像地址返回同一批站点时，来源库不能把同一站点列两遍
func TestProvidersDedupeAcrossConfigURLs(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/config.json", func(w http.ResponseWriter, r *http.Request) {
		base := "http://" + r.Host
		fmt.Fprintf(w, `{"sites":[
			{"key":"a","name":"站点A","type":1,"api":"%s/api.php/provide/vod/"},
			{"key":"b","name":"站点B","type":1,"api":"%s/cmsB/api.php/provide/vod?ac=list"}
		]}`, base, base)
	})
	server := httptest.NewServer(mux)
	defer server.Close()

	settings := newTestSettings(t, fmt.Sprintf(`{"cmsSources":["%s/config.json","%s/config.json?mirror=1"]}`,
		server.URL, server.URL))
	service := NewService(settings)

	sources, err := service.Sources(context.Background())
	if err != nil {
		t.Fatalf("Sources 失败: %v", err)
	}
	if len(sources) != 2 {
		t.Fatalf("跨配置重复站点未去重，得到 %d 个: %+v", len(sources), sources)
	}
	if sources[0].ID != "cms0_a" || sources[1].ID != "cms0_b" {
		t.Fatalf("去重后应保留首个配置的源: %+v", sources)
	}
}

func TestCanonicalAPIKeyIgnoresTrailingSlashAndAC(t *testing.T) {
	first := canonicalAPIKey("https://Example.com/api.php/provide/vod/?ac=list")
	second := canonicalAPIKey("https://example.com/api.php/provide/vod")
	if first != second {
		t.Fatalf("同一站点归一化结果不一致: %q vs %q", first, second)
	}
}
