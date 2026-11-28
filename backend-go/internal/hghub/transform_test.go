package hghub

import (
	"encoding/json"
	"testing"

	"github.com/dop251/goja"
)

// demoPlugin 是一份最小 HPP 插件（形状对齐 HGhub 文档 01 §1.1）。
const demoPlugin = `
export const meta = {
  id: "demo",
  name: "示例源",
  version: "1.0.0",
  protocol: 1,
  description: "一句话简介",
};

export default function (hg) {
  return {
    media: {
      async getDetail({ id }) {
        return {
          id,
          title: "作品 " + id,
          playlists: [
            {
              id: "main",
              episodes: [{ id: "e1", index: 1, label: "1" }],
            },
          ],
        };
      },
      async resolvePlayback({ mediaId, episodeId }) {
        return {
          streams: [
            {
              url: "https://cdn.example.com/" + mediaId + "/" + episodeId + ".m3u8",
              kind: "media",
              format: "hls",
            },
          ],
        };
      },
    },
    search: {
      async search({ query }) {
        return { items: [{ id: "1", title: query + " 的结果" }] };
      },
    },
  };
}
`

// TestTransformProducesRunnableModule 验证转换产物在 goja 里可取到 meta 与工厂函数。
//
// 这是整条链路的地基：goja 不认 `export`，转换一旦走形（导出被改名、IIFE 变成
// 局部变量），运行时拿到的就是 undefined，后面所有能力都会静默失效。
func TestTransformProducesRunnableModule(t *testing.T) {
	code, err := transformPluginSource(demoPlugin)
	if err != nil {
		t.Fatalf("转换失败: %v", err)
	}

	vm := goja.New()
	if _, err := vm.RunString(code); err != nil {
		t.Fatalf("执行失败: %v\n%s", err, code)
	}

	exported := vm.Get(hppGlobalName)
	if exported == nil || goja.IsUndefined(exported) {
		t.Fatalf("没有拿到全局 %s", hppGlobalName)
	}

	// meta 必须是普通对象，且不依赖工厂函数就能读到。
	metaValue := exported.ToObject(vm).Get("meta")
	if goja.IsUndefined(metaValue) {
		t.Fatalf("导出里没有 meta")
	}
	var meta map[string]any
	raw, err := json.Marshal(metaValue.Export())
	if err != nil {
		t.Fatalf("meta 不可序列化: %v", err)
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		t.Fatalf("meta 反序列化失败: %v", err)
	}
	if meta["id"] != "demo" || meta["name"] != "示例源" {
		t.Fatalf("meta 字段不对: %+v", meta)
	}

	// 默认导出必须是函数：工厂接收 hg，返回插件对象。
	factory, ok := goja.AssertFunction(exported.ToObject(vm).Get("default"))
	if !ok {
		t.Fatalf("default 不是函数")
	}
	hg := vm.NewObject()
	pluginValue, err := factory(goja.Undefined(), hg)
	if err != nil {
		t.Fatalf("工厂函数执行失败: %v", err)
	}
	if pluginValue == nil || goja.IsUndefined(pluginValue) {
		t.Fatalf("工厂没有返回插件对象")
	}

	// 能力命名空间要能取到方法；async 结果在 goja 里由 job queue 就地结算。
	searchNS := pluginValue.ToObject(vm).Get("search")
	if searchNS == nil || goja.IsUndefined(searchNS) {
		t.Fatalf("插件对象缺少 search 能力")
	}
	searchFn, ok := goja.AssertFunction(searchNS.ToObject(vm).Get("search"))
	if !ok {
		t.Fatalf("search.search 不是函数")
	}
	params := vm.NewObject()
	_ = params.Set("query", "海贼")
	result, err := searchFn(searchNS, params)
	if err != nil {
		t.Fatalf("search 调用失败: %v", err)
	}
	// async 函数返回 Promise，goja 在 RunString/job queue 结算后可直接取状态。
	promise, ok := result.Export().(*goja.Promise)
	if !ok {
		t.Fatalf("search 没有返回 Promise，实际是 %T", result.Export())
	}
	if promise.State() != goja.PromiseStateFulfilled {
		t.Fatalf("Promise 未结算，状态 %v", promise.State())
	}
	resolved := promise.Result().Export().(map[string]any)
	items := resolved["items"].([]any)
	first := items[0].(map[string]any)
	if first["title"] != "海贼 的结果" {
		t.Fatalf("search 结果不对: %+v", first)
	}
}
