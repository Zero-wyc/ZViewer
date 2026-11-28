package anisubs

import "testing"

// 官方订阅仓库同时发布单源文件（裸的 MediaSource，没有订阅外壳）。
// 推荐位会直接给这些地址，解码与 id 必须撑得住「一次只订一个源」。
func TestSingleSourceSubscription(t *testing.T) {
	const body = `{"id":"er-k-dongman","factoryId":"web-selector","version":2,` +
		`"arguments":{"name":"2k动漫","searchConfig":{"searchUrl":"https://example.com/search?q={keyword}"}}}`

	subscription, err := decodeSubscription(body)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !subscription.SingleSource {
		t.Fatal("单源文件应标记 SingleSource")
	}
	if sources := subscription.Sources(); len(sources) != 1 || sources[0].Arguments.Name != "2k动漫" {
		t.Fatalf("单源解析结果不对：%+v", sources)
	}

	first := BuildProvidersFromSubscription(subscription, nil, "https://example.com/a.json")
	second := BuildProvidersFromSubscription(subscription, nil, "https://example.com/b.json")
	if len(first) != 1 || len(second) != 1 {
		t.Fatalf("provider 数量不对：%d / %d", len(first), len(second))
	}
	if first[0].ID == second[0].ID {
		t.Fatalf("两个单源订阅撞了同一个 id：%s", first[0].ID)
	}
	again := BuildProvidersFromSubscription(subscription, nil, "https://example.com/a.json")
	if again[0].ID != first[0].ID {
		t.Fatalf("同一个地址的 id 不稳定：%s vs %s", first[0].ID, again[0].ID)
	}
}

// 正常订阅不受影响：老 id 不能变，否则已加入房间的影片会失联。
func TestSubscriptionIDsUnchanged(t *testing.T) {
	const body = `{"schemaVersion":2,"mediaSources":[` +
		`{"factoryId":"web-selector","version":2,"arguments":{"name":"TvTFun",` +
		`"searchConfig":{"searchUrl":"https://example.com/search?q={keyword}"}}}]}`
	subscription, err := decodeSubscription(body)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if subscription.SingleSource {
		t.Fatal("正常订阅不该标记 SingleSource")
	}
	providers := BuildProvidersFromSubscription(subscription, nil, "https://example.com/css1.json")
	if len(providers) != 1 || providers[0].ID != "ani_subs_web-selector_0" {
		t.Fatalf("订阅 id 变了：%+v", providers)
	}
}
