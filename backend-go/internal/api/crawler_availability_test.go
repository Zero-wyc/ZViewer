package api

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestFilterCrawlerDisabledSources(t *testing.T) {
	sources := []map[string]any{
		{"id": "ani_subs_web-selector_0_aaa", "name": "2k动漫"},
		{"id": "ani_subs_web-selector_0_bbb", "name": "嘀嗒影视"},
	}
	// 内置库的 id 会随配置顺序漂移，按名字记的黑名单也必须生效。
	got := filterCrawlerDisabledSources(sources, []string{"2k动漫"})
	if len(got) != 1 || got[0]["name"] != "嘀嗒影视" {
		t.Fatalf("按名称过滤失败：%+v", got)
	}
	got = filterCrawlerDisabledSources(sources, []string{"ani_subs_web-selector_0_bbb"})
	if len(got) != 1 || got[0]["name"] != "2k动漫" {
		t.Fatalf("按 id 过滤失败：%+v", got)
	}
	if got := filterCrawlerDisabledSources(sources, nil); len(got) != 2 {
		t.Fatalf("空黑名单不该改动列表：%+v", got)
	}
}

func TestProbeWithTimeout(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if reason, ok := probeWithTimeout(ctx, func(context.Context) error { return nil }); !ok || reason != "" {
		t.Fatalf("成功探测结果不对：ok=%v reason=%q", ok, reason)
	}
	if reason, ok := probeWithTimeout(ctx, func(context.Context) error { return errors.New("HTTP 403") }); ok || reason != "HTTP 403" {
		t.Fatalf("失败探测结果不对：ok=%v reason=%q", ok, reason)
	}

	// 用一个不依赖固定秒数的通道同步，避免 CI 上 12s 太久。
	release := make(chan struct{})
	probeCtx, probeCancel := context.WithTimeout(ctx, time.Millisecond)
	defer probeCancel()
	reason, ok := probeWithTimeout(probeCtx, func(context.Context) error {
		<-release
		return nil
	})
	if ok || reason != "检测超时" {
		t.Fatalf("超时探测结果不对：ok=%v reason=%q", ok, reason)
	}
	close(release)
}
