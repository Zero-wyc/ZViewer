package cms

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 普通 Search 把坏站吞成空结果（搜索页不该 502），但可用性检测必须看到错误，
// 否则坏站恒显示「可用」，自动移除永远不会把它加入黑名单。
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
