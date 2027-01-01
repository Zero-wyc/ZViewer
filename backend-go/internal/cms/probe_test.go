package cms

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 普通 Search 把坏站吞成空结果，可用性检测必须透出错误，否则坏站恒显示可用
func TestSearchProbeExposesNetworkError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()

	provider := NewProvider(Site{Key: "bad", Name: "坏站", API: server.URL + "/api.php/provide/vod"})

	results, err := provider.Search(context.Background(), "动漫")
	if err != nil || len(results) != 0 {
		t.Fatalf("普通 Search 应保持吞错行为：err=%v results=%+v", err, results)
	}

	_, err = provider.SearchProbe(context.Background(), "动漫")
	if err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatalf("SearchProbe 应透出 403，实际 %v", err)
	}
}

func TestSearchProbeAcceptsEmptyResult(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"code":0,"list":[]}`)
	}))
	defer server.Close()

	provider := NewProvider(Site{Key: "empty", Name: "空结果站", API: server.URL + "/api.php/provide/vod"})
	results, err := provider.SearchProbe(context.Background(), "动漫")
	if err != nil {
		t.Fatalf("空结果但站点可达不该报错：%v", err)
	}
	if len(results) != 0 {
		t.Fatalf("结果数不对：%+v", results)
	}
}

func TestSearchProbeExposesInvalidJSON(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "not json")
	}))
	defer server.Close()

	provider := NewProvider(Site{Key: "broken", Name: "坏 JSON 站", API: server.URL + "/api.php/provide/vod"})
	if _, err := provider.SearchProbe(context.Background(), "动漫"); err == nil {
		t.Fatal("非法 JSON 应被探测判为失败")
	}
}

// 站点白纸黑字返回「暂不支持搜索」时要能看出是站点限制，而不是解析出错
func TestSearchProbeExplainsSearchUnsupported(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "暂不支持搜索")
	}))
	defer server.Close()

	provider := NewProvider(Site{Key: "no-search", Name: "禁搜站", API: server.URL + "/api.php/provide/vod"})
	_, err := provider.SearchProbe(context.Background(), "动漫")
	if err == nil || !strings.Contains(err.Error(), "暂不支持搜索") || !strings.Contains(err.Error(), "可能不支持搜索") {
		t.Fatalf("错误信息应指出站点不支持搜索，实际: %v", err)
	}
}
