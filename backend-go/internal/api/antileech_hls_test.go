package api

import (
	"net/url"
	"testing"
)

// Antileech 代理的 m3u8 改写：AniCh 的 HLS 线路在代理模式下必须把分片/子清单/密钥
// 的地址也改写成代理 URL，并带上原请求的防盗链头参数

func TestAntileechHLSRewriter(t *testing.T) {
	original := url.Values{}
	original.Set("url", "https://cdn.example.com/video/index.m3u8")
	original.Set("referer", "https://anich.example/")
	original.Set("userAgent", "AniCh/1.5.32")
	original.Set("origin", "https://anich.example")
	original.Set("cookie", "a=1")
	rewrite := antileechHLSRewriter("anich", original)
	playlist := "https://cdn.example.com/video/720p/index.m3u8?sign=1"

	cases := []struct {
		uri  string
		want string
	}{
		{"seg-1.ts", "https://cdn.example.com/video/720p/seg-1.ts"},
		{"../audio/a.m4s", "https://cdn.example.com/video/audio/a.m4s"},
		{"https://other.cdn/seg.ts?x=1", "https://other.cdn/seg.ts?x=1"},
		{"//other.cdn/seg.ts", "https://other.cdn/seg.ts"},
	}
	for _, c := range cases {
		rewritten := rewrite(c.uri, playlist)
		if rewritten == "" {
			t.Fatalf("URI %q 未改写", c.uri)
		}
		parsed, err := url.Parse(rewritten)
		if err != nil {
			t.Fatalf("改写结果非法 %q: %v", rewritten, err)
		}
		if parsed.Path != "/api/stream/anich/proxy" {
			t.Errorf("路径 = %q，期望 /api/stream/anich/proxy", parsed.Path)
		}
		query := parsed.Query()
		if query.Get("url") != c.want {
			t.Errorf("URI %q 改写 url = %q，期望 %q", c.uri, query.Get("url"), c.want)
		}
		if query.Get("referer") != "https://anich.example/" || query.Get("origin") != "https://anich.example" ||
			query.Get("userAgent") != "AniCh/1.5.32" || query.Get("cookie") != "a=1" {
			t.Errorf("防盗链头未完整透传: %v", query)
		}
		if len(query) != 5 {
			t.Errorf("query 参数数 = %d，期望 5: %v", len(query), query)
		}
	}

	// 未提供防盗链头时不写入多余参数
	bare := antileechHLSRewriter("anich", url.Values{})
	parsed, err := url.Parse(bare("seg.ts", playlist))
	if err != nil {
		t.Fatalf("改写结果非法: %v", err)
	}
	if len(parsed.Query()) != 1 || parsed.Query().Get("url") != "https://cdn.example.com/video/720p/seg.ts" {
		t.Errorf("空头参数 query = %v", parsed.Query())
	}

	// 非法输入作废
	if got := rewrite("javascript:alert(1)", playlist); got != "" {
		t.Errorf("非 http(s) URI 应返回空串，实际 %q", got)
	}
	if got := rewrite("seg.ts", "://bad"); got != "" {
		t.Errorf("非法 playlist 地址应返回空串，实际 %q", got)
	}

	// 只有 AniCh 开启改写，避免改变其他数据源现有行为
	if !rewriteHLSModules["anich"] {
		t.Error("anich 应开启 HLS 改写")
	}
	if rewriteHLSModules["kazumi"] || rewriteHLSModules["anime"] {
		t.Error("非 anich 模块不应开启 HLS 改写")
	}
}
