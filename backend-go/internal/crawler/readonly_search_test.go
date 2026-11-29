package crawler

import (
	"net/http"
	"testing"
)

type countingRepairer struct{ calls int }

func (r *countingRepairer) Repair(rule *Rule, keyword, errorMessage string) (map[string]any, error) {
	r.calls++
	return map[string]any{"success": false, "error": "test"}, nil
}

// 可用性检测用 SearchReadOnly，空结果不该触发 LLM 修规则并写回。
func TestSearchReadOnlySkipsRepair(t *testing.T) {
	wrapper, store, shutdown := newTestServiceWithURL(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`<html><body><div class="none">空</div></body></html>`))
	}))
	defer shutdown()
	if _, err := store.Save(ruleForServer(wrapper.baseURL, ".result-item"), ""); err != nil {
		t.Fatalf("save: %v", err)
	}

	repairer := &countingRepairer{}
	wrapper.service.SetRepairer(repairer, true, 0)

	if _, err := wrapper.service.SearchReadOnly("本地站", "动漫", "", "root", 3, nil); err != nil {
		t.Fatalf("SearchReadOnly 失败: %v", err)
	}
	if repairer.calls != 0 {
		t.Fatalf("只读搜索不该触发 repair，实际调用 %d 次", repairer.calls)
	}

	// 对照：普通 Search 在同样条件下确实会触发 repair。
	if _, err := wrapper.service.Search("本地站", "动漫", "", "root", 3, nil, false); err != nil {
		t.Fatalf("Search 失败: %v", err)
	}
	if repairer.calls == 0 {
		t.Fatal("普通 Search 应触发 repair（对照组）")
	}
}
