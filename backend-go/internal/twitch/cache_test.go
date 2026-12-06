package twitch

import (
	"context"
	"testing"
	"time"
)

const (
	testLiveChannel = `{"user":{"id":"1","login":"shroud","displayName":"shroud","broadcastSettings":{"title":"hi"},"stream":{"id":"99","viewersCount":100,"createdAt":"2026-12-05T03:00:00Z"}}}`
	// 令牌有效期放到很远，避免缓存 TTL 被到期余量吃掉
	testLiveToken = `{"streamPlaybackAccessToken":{"value":"{\"expires\":4102444800,\"geoblock_reason\":\"\"}","signature":"sig"}}`
	testManifest  = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nhttps://x/720.m3u8\n"

	testVideoJSON    = `{"video":{"id":"123","title":"rec","lengthSeconds":100,"previewThumbnailURL":"https://x/{height}.jpg"}}`
	testVODTokenJSON = `{"videoPlaybackAccessToken":{"value":"{\"expires\":4102444800,\"geoblock_reason\":\"\"}","signature":"sig"}}`
)

// 直播解析现在把频道信息与取流令牌合并成一次 GQL 批量请求。
func TestResolveLiveUsesSingleGQLCall(t *testing.T) {
	transport := &fakeTransport{
		channelJSON: testLiveChannel,
		tokenJSON:   testLiveToken,
		manifest:    testManifest,
	}
	client := newTestClient(t, transport)

	if _, err := client.ResolveLive(context.Background(), "shroud"); err != nil {
		t.Fatalf("ResolveLive 失败: %v", err)
	}
	if transport.gqlCalls != 1 {
		t.Fatalf("GQL 请求次数 = %d, 期望 1（频道信息与令牌应合并）", transport.gqlCalls)
	}
}

// 录播解析同样合并成一次 GQL 批量请求。
func TestResolveVODUsesSingleGQLCall(t *testing.T) {
	transport := &fakeTransport{
		videoJSON:    testVideoJSON,
		vodTokenJSON: testVODTokenJSON,
		manifest:     testManifest,
	}
	client := newTestClient(t, transport)

	if _, err := client.ResolveVOD(context.Background(), "123"); err != nil {
		t.Fatalf("ResolveVOD 失败: %v", err)
	}
	if transport.gqlCalls != 1 {
		t.Fatalf("GQL 请求次数 = %d, 期望 1（录播信息与令牌应合并）", transport.gqlCalls)
	}
}

// 第二次解析命中缓存，不应再打上游。
func TestResolveLiveCacheHit(t *testing.T) {
	transport := &fakeTransport{
		channelJSON: testLiveChannel,
		tokenJSON:   testLiveToken,
		manifest:    testManifest,
	}
	client := newTestClient(t, transport)

	first, err := client.ResolveLive(context.Background(), "shroud")
	if err != nil {
		t.Fatalf("首次解析失败: %v", err)
	}
	if _, err := client.ResolveLive(context.Background(), "shroud"); err != nil {
		t.Fatalf("第二次解析失败: %v", err)
	}
	if transport.gqlCalls != 1 || transport.manifestHit != true {
		t.Fatalf("第二次仍打上游: gql=%d", transport.gqlCalls)
	}

	// 缓存返回的必须是副本：改它不能污染缓存
	first.Qualities[0].ID = 1
	third, err := client.ResolveLive(context.Background(), "shroud")
	if err != nil {
		t.Fatalf("第三次解析失败: %v", err)
	}
	if third.Qualities[0].ID != 720 {
		t.Fatalf("缓存被调用方改动污染: %+v", third.Qualities)
	}
}

// 录播第二次解析命中缓存。
func TestResolveVODCacheHit(t *testing.T) {
	transport := &fakeTransport{
		videoJSON:    testVideoJSON,
		vodTokenJSON: testVODTokenJSON,
		manifest:     testManifest,
	}
	client := newTestClient(t, transport)

	if _, err := client.ResolveVOD(context.Background(), "123"); err != nil {
		t.Fatalf("首次解析失败: %v", err)
	}
	if _, err := client.ResolveVOD(context.Background(), "123"); err != nil {
		t.Fatalf("第二次解析失败: %v", err)
	}
	if transport.gqlCalls != 1 {
		t.Fatalf("第二次仍打上游: gql=%d", transport.gqlCalls)
	}
}

// 令牌失败时频道信息仍要能读出来（未开播的常见形态）。
func TestResolveLiveToleratesTokenError(t *testing.T) {
	transport := &fakeTransport{
		channelJSON: `{"user":{"id":"1","login":"shroud","displayName":"shroud","stream":null}}`,
		// tokenJSON 留空 → fake 返回 {"data":null}
	}
	client := newTestClient(t, transport)

	result, err := client.ResolveLive(context.Background(), "shroud")
	if err != nil {
		t.Fatalf("未开播不应报错: %v", err)
	}
	if result.Channel == nil || result.Channel.DisplayName != "shroud" {
		t.Fatalf("频道信息丢失: %+v", result.Channel)
	}
	if result.Channel.Live {
		t.Fatalf("不应判定为直播中")
	}
}

// cacheTTL 不能超过令牌剩余时间，也不能为负。
func TestCacheTTL(t *testing.T) {
	now := time.Now()
	if got := cacheTTL(0, vodCacheMaxTTL, now); got != vodCacheMaxTTL {
		t.Fatalf("无到期时间应取上限: %v", got)
	}
	if got := cacheTTL(now.Add(time.Hour).Unix(), vodCacheMaxTTL, now); got != vodCacheMaxTTL {
		t.Fatalf("长有效期应取上限: %v", got)
	}
	short := now.Add(90 * time.Second).Unix()
	if got := cacheTTL(short, vodCacheMaxTTL, now); got <= 0 || got > 90*time.Second {
		t.Fatalf("短有效期应扣掉余量: %v", got)
	}
	if got := cacheTTL(now.Add(10*time.Second).Unix(), vodCacheMaxTTL, now); got != 0 {
		t.Fatalf("余量吃掉全部有效期时应返回 0: %v", got)
	}
}
