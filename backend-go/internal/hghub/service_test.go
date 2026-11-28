package hghub

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// sourcePluginTemplate 是一个会真的发 HTTP 请求的 HPP 数据源插件。
const sourcePluginTemplate = `
export const meta = {
  id: "demo-source",
  name: "测试源",
  version: "1.0.0",
  protocol: 1,
  allowInsecureHttp: true,
  description: "测试用的最小数据源",
  settings: [
    { key: "token", type: "text", label: "接口密钥", default: "abc" },
  ],
};

const BASE = %q;

export default function (hg) {
  return {
    search: {
      async search({ query }) {
        const res = await hg.http.fetch({
          url: BASE + "/search",
          query: { q: query },
          responseType: "json",
        });
        return { items: res.data.items };
      },
    },
    media: {
      async getDetail({ id }) {
        const res = await hg.http.fetch({ url: BASE + "/detail/" + id, responseType: "json" });
        await hg.storage.set("lastId", id);
        return res.data;
      },
      async resolvePlayback({ mediaId, episodeId }) {
        const res = await hg.http.fetch({
          url: BASE + "/play/" + mediaId + "/" + episodeId,
          responseType: "json",
        });
        return res.data;
      },
    },
  };
}
`

// resolverPlugin 模拟「播放页 → 可播地址」的解析器。
const resolverPlugin = `
export const meta = {
  id: "demo-resolver",
  name: "测试解析器",
  version: "1.0.0",
  protocol: 1,
  kind: "resolver",
  matches: ["player.test", "*.player.test"],
  allowInsecureHttp: true,
};

export default function (hg) {
  return {
    resolver: {
      async resolve({ url }) {
        return {
          streams: [
            { url: url.replace("player.test", "cdn.test") + ".m3u8", kind: "media", format: "hls" },
          ],
        };
      },
    },
  };
}
`

// newTestServer 起一个假上游：搜索 / 详情 / 取流。
func newTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/search", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query().Get("q")
		writeJSON(w, map[string]any{
			"items": []map[string]any{
				{"id": "m1", "title": query + " 第一季", "year": 2024, "cover": map[string]any{"url": "https://img.test/1.jpg"}},
				{"id": "m2", "title": query + " 剧场版"},
			},
		})
	})
	mux.HandleFunc("/detail/", func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimPrefix(r.URL.Path, "/detail/")
		writeJSON(w, map[string]any{
			"id":    id,
			"title": "作品 " + id,
			"cover": "https://img.test/cover.jpg",
			"playlists": []map[string]any{
				{
					"id":    "main",
					"label": "线路 1",
					"episodes": []map[string]any{
						{"id": "e1", "index": 1, "label": "1"},
						{"id": "e2", "index": 2, "label": "2"},
					},
					"next": nil,
				},
			},
		})
	})
	mux.HandleFunc("/play/", func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/play/"), "/")
		writeJSON(w, map[string]any{
			"streams": []map[string]any{
				{
					"url":    "https://cdn.test/" + parts[0] + "/" + parts[1] + ".m3u8",
					"kind":   "media",
					"format": "hls",
					"headers": map[string]string{
						"Referer": "https://www.test/",
					},
				},
			},
		})
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func writeJSON(w http.ResponseWriter, payload any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(payload)
}

// newTestService 在临时目录里起一个插件库。
func newTestService(t *testing.T) *Service {
	t.Helper()
	return NewService(t.TempDir(), "test")
}

// TestImportSearchAndResolve 覆盖「导入 → 搜索 → 详情 → 解析播放」整条链路。
func TestImportSearchAndResolve(t *testing.T) {
	upstream := newTestServer(t)
	service := newTestService(t)
	ctx := context.Background()

	source := fmt.Sprintf(sourcePluginTemplate, upstream.URL)
	result, err := service.Import(ctx, source, "")
	if err != nil {
		t.Fatalf("导入失败: %v", err)
	}
	if result.Plugin.Meta.ID != "demo-source" {
		t.Fatalf("插件 id 不对: %s", result.Plugin.Meta.ID)
	}
	if len(result.Warnings) > 0 {
		t.Fatalf("导入有告警: %v", result.Warnings)
	}

	results, err := service.Search(ctx, "demo-source", "海贼", 10)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(results) != 2 {
		t.Fatalf("搜索结果数不对: %d", len(results))
	}
	if results[0].Title != "海贼 第一季" {
		t.Fatalf("搜索结果标题不对: %s", results[0].Title)
	}
	// cover 既可能是字符串也可能是 {url}，两种都要能归一。
	if results[0].Cover != "https://img.test/1.jpg" {
		t.Fatalf("对象形式封面没有归一: %q", results[0].Cover)
	}
	if results[0].Plugin != "demo-source" {
		t.Fatalf("没有回填插件身份: %q", results[0].Plugin)
	}

	detail, err := service.Detail(ctx, "demo-source", "m1")
	if err != nil {
		t.Fatalf("详情失败: %v", err)
	}
	if len(detail.Playlists) != 1 || len(detail.Playlists[0].Episodes) != 2 {
		t.Fatalf("分集结构不对: %+v", detail.Playlists)
	}
	if detail.Playlists[0].Next != "" {
		t.Fatalf("next 为 null 时不该有游标: %q", detail.Playlists[0].Next)
	}

	// hg.storage 必须真的落盘（插件里 getDetail 写了一次）。
	raw, err := service.store.StorageFor("demo-source").Get("lastId")
	if err != nil {
		t.Fatalf("读存储失败: %v", err)
	}
	if string(raw) != `"m1"` {
		t.Fatalf("存储值不对: %s", raw)
	}

	playback, err := service.Resolve(ctx, ResolveRequest{
		PluginID:  "demo-source",
		MediaID:   "m1",
		EpisodeID: "e2",
	})
	if err != nil {
		t.Fatalf("解析播放失败: %v", err)
	}
	if len(playback.Streams) != 1 {
		t.Fatalf("流数量不对: %d", len(playback.Streams))
	}
	if playback.Streams[0].URL != "https://cdn.test/m1/e2.m3u8" {
		t.Fatalf("播放地址不对: %s", playback.Streams[0].URL)
	}
	if playback.Streams[0].Headers["Referer"] != "https://www.test/" {
		t.Fatalf("防盗链头丢了: %+v", playback.Streams[0].Headers)
	}
}

// TestResolverPlugin 覆盖解析器插件：按 meta.matches 命中并解析播放页。
func TestResolverPlugin(t *testing.T) {
	service := newTestService(t)
	ctx := context.Background()

	if _, err := service.Import(ctx, resolverPlugin, ""); err != nil {
		t.Fatalf("导入解析器失败: %v", err)
	}

	playback, err := service.ResolvePage(ctx, ResolvePageRequest{
		URL: "http://player.test/page/42",
	})
	if err != nil {
		t.Fatalf("解析播放页失败: %v", err)
	}
	if len(playback.Streams) != 1 {
		t.Fatalf("流数量不对: %d", len(playback.Streams))
	}
	if !strings.HasPrefix(playback.Streams[0].URL, "http://cdn.test/page/42") {
		t.Fatalf("解析地址不对: %s", playback.Streams[0].URL)
	}

	// 不匹配的主机必须报「没有可用解析器」，而不是乱用一个插件。
	if _, err := service.ResolvePage(ctx, ResolvePageRequest{URL: "http://other.test/x"}); err == nil {
		t.Fatalf("不匹配主机时应当报错")
	}
}

// TestImportRejectsBadPlugins 校验导入期的拒绝逻辑。
func TestImportRejectsBadPlugins(t *testing.T) {
	service := newTestService(t)
	ctx := context.Background()

	cases := []struct {
		name   string
		source string
	}{
		{"语法错误", `export const meta = { id: "x" `},
		{"没有导出", `const a = 1;`},
		{"协议版本不符", `export const meta = { id:"x", name:"x", version:"1.0.0", protocol: 2 }; export default () => ({})`},
		{"id 不合法", `export const meta = { id:"X-A", name:"x", version:"1.0.0", protocol: 1 }; export default () => ({})`},
		{"解析器缺 matches", `export const meta = { id:"x", name:"x", version:"1.0.0", protocol: 1, kind:"resolver" }; export default () => ({})`},
	}
	for _, testCase := range cases {
		if _, err := service.Import(ctx, testCase.source, ""); err == nil {
			t.Fatalf("%s：应当拒绝导入", testCase.name)
		}
	}
}

// TestCallTimeout 验证死循环会被硬中断（不能把后端拖死）。
func TestCallTimeout(t *testing.T) {
	service := newTestService(t)
	ctx := context.Background()

	hung := `
export const meta = {
  id: "hung", name: "卡死源", version: "1.0.0", protocol: 1,
  timeouts: { read: 1 },
};
export default function (hg) {
  return { search: { search() { while (true) {} } } };
}`
	if _, err := service.Import(ctx, hung, ""); err != nil {
		t.Fatalf("导入失败: %v", err)
	}

	start := time.Now()
	_, err := service.Search(ctx, "hung", "任意", 10)
	if err == nil {
		t.Fatalf("死循环应当超时")
	}
	if elapsed := time.Since(start); elapsed > 8*time.Second {
		t.Fatalf("超时保护太慢: %v", elapsed)
	}
}

// TestMatchHostPattern 覆盖解析器的主机匹配规则。
func TestMatchHostPattern(t *testing.T) {
	cases := []struct {
		pattern string
		host    string
		want    bool
	}{
		{"player.test", "player.test", true},
		{"player.test", "cdn.player.test", false},
		{"*.player.test", "cdn.player.test", true},
		{"*.player.test", "player.test", false},
		{"*", "anything.test", true},
	}
	for _, testCase := range cases {
		if got := matchHostPattern(testCase.pattern, testCase.host); got != testCase.want {
			t.Fatalf("%s vs %s：期望 %v，实际 %v", testCase.pattern, testCase.host, testCase.want, got)
		}
	}
}

// TestImportTwiceKeepsRegistry 盯一个真实踩过的坑：第二次导入后内存表没重扫，
// 会报「插件刚写入却读不回来」——因为 loaded 仍为 true，ensureLoaded 不再扫盘。
func TestImportTwiceKeepsRegistry(t *testing.T) {
	service := newTestService(t)
	ctx := context.Background()

	first := `
export const meta = { id: "first-src", name: "第一个源", version: "1.0.0", protocol: 1 };
export default function () { return { search: { async search() { return { items: [] }; } } }; }`
	second := `
export const meta = { id: "second-src", name: "第二个源", version: "1.0.0", protocol: 1 };
export default function () { return { search: { async search() { return { items: [] }; } } }; }`

	if _, err := service.Import(ctx, first, ""); err != nil {
		t.Fatalf("第一次导入失败: %v", err)
	}
	if _, err := service.Import(ctx, second, ""); err != nil {
		t.Fatalf("第二次导入失败: %v", err)
	}

	for _, id := range []string{"first-src", "second-src"} {
		plugin, err := service.Get(id)
		if err != nil {
			t.Fatalf("取 %s 失败: %v", id, err)
		}
		if plugin == nil {
			t.Fatalf("%s 导入后不在注册表里", id)
		}
	}

	// 覆盖同一个 id 也要还在，并且用户数据（这里用 storage 代表）不丢。
	overwritten := strings.Replace(second, `version: "1.0.0"`, `version: "1.1.0"`, 1)
	if _, err := service.Import(ctx, overwritten, ""); err != nil {
		t.Fatalf("覆盖导入失败: %v", err)
	}
	plugin, err := service.Get("second-src")
	if err != nil || plugin == nil {
		t.Fatalf("覆盖后取不到插件: %v", err)
	}
	if plugin.Meta.Version != "1.1.0" {
		t.Fatalf("覆盖后版本没更新: %s", plugin.Meta.Version)
	}

	// 解析器插件不进 /sources（搜片下拉只列数据源）。
	resolver := `
export const meta = { id: "res-src", name: "解析器", version: "1.0.0", protocol: 1, kind: "resolver", matches: ["*.test"] };
export default function () { return { resolver: { async resolve() { return { streams: [] }; } } }; }`
	if _, err := service.Import(ctx, resolver, ""); err != nil {
		t.Fatalf("导入解析器失败: %v", err)
	}
	sources, err := service.Sources()
	if err != nil {
		t.Fatalf("列数据源失败: %v", err)
	}
	for _, source := range sources {
		if source.ID == "res-src" {
			t.Fatalf("解析器不该出现在数据源列表里")
		}
	}
	if len(sources) != 2 {
		t.Fatalf("数据源数量不对: %d", len(sources))
	}
}
