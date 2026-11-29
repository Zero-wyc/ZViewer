package hghub

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

// 插件调用 hg.cookies.set 的写法取自内置 aowu 插件的反爬分支。
// 以前宿主没挂 hg.cookies，插件直接 TypeError，整次搜索失败。
const cookiePlugin = `
export const meta = {
  id: "cookie-source",
  name: "Cookie 测试源",
  version: "1.0.0",
  protocol: 1,
  allowInsecureHttp: true,
  description: "验证 hg.cookies",
};

const BASE = %q;

export default function (hg) {
  return {
    search: {
      async search({ query }) {
        await hg.cookies.set({
          url: BASE,
          cookie: { name: "validator", value: "passed", path: "/" },
        });
        const stored = await hg.cookies.get({ url: BASE, name: "validator" });
        const res = await hg.http.fetch({ url: BASE + "/search", responseType: "json" });
        return { items: [{ id: "1", title: String(stored && stored.value) + ":" + (res.data.cookie || "none") }] };
      },
    },
  };
}
`

func TestHGCookiesAvailableToPlugin(t *testing.T) {
	var seenCookie string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenCookie = r.Header.Get("Cookie")
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"items":[]}`)
	}))
	defer upstream.Close()

	service := newTestService(t)
	result, err := service.Import(context.Background(), fmt.Sprintf(cookiePlugin, upstream.URL), "")
	if err != nil {
		t.Fatalf("导入失败: %v", err)
	}
	// 测试插件只实现 search，media 缺失的告警属预期。
	_ = result.Warnings

	results, err := service.Search(context.Background(), result.Plugin.Meta.ID, "test", 5)
	if err != nil {
		t.Fatalf("搜索失败（hg.cookies 未注入会在这里报 TypeError）: %v", err)
	}
	if len(results) != 1 {
		t.Fatalf("结果数不对: %+v", results)
	}
	if seenCookie != "validator=passed" {
		t.Errorf("上游收到的 Cookie = %q，期望 validator=passed（标题=%q）", seenCookie, results[0].Title)
	}
}

func TestHGCookiesRemove(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"items":[]}`)
	}))
	defer upstream.Close()

	plugin := fmt.Sprintf(`
export const meta = { id: "cookie-remove", name: "Cookie 删除", version: "1.0.0", protocol: 1, allowInsecureHttp: true };
const BASE = %q;
export default function (hg) {
  return { search: { async search() {
    await hg.cookies.set({ url: BASE, cookie: { name: "x", value: "1", path: "/" } });
    await hg.cookies.remove({ url: BASE, name: "x" });
    const after = await hg.cookies.get({ url: BASE, name: "x" });
    return { items: [{ id: "1", title: after ? "still-there" : "gone" }] };
  } } };
}
`, upstream.URL)
	service := newTestService(t)
	result, err := service.Import(context.Background(), plugin, "")
	if err != nil {
		t.Fatalf("导入失败: %v", err)
	}
	results, err := service.Search(context.Background(), result.Plugin.Meta.ID, "test", 5)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(results) != 1 || results[0].Title != "gone" {
		t.Fatalf("删除后不该再取到 cookie: %+v", results)
	}
}
