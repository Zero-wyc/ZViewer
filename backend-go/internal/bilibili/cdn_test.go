package bilibili

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

// resetProbeCache 清空探测结果缓存
func resetProbeCache() {
	probeCache.mu.Lock()
	defer probeCache.mu.Unlock()
	probeCache.items = make(map[string]probeCacheEntry)
}

// TestCheckURLReachableCachesProbe 验证同一地址在短时间内只探测一次
//
// 一次解析会对主备地址各 HEAD 一次，重复地址不该重复探测
func TestCheckURLReachableCachesProbe(t *testing.T) {
	resetProbeCache()
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&hits, 1)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	first := server.URL + "/audio.m4s?deadline=1&upsig=abc"
	if !checkURLReachable(context.Background(), first) {
		t.Fatal("首次探测应判定可达")
	}
	if !checkURLReachable(context.Background(), first) {
		t.Fatal("缓存命中仍应判定可达")
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("HEAD 次数 = %d，期望 1（第二次命中缓存）", got)
	}

	// 不同地址不能串用缓存
	checkURLReachable(context.Background(), server.URL+"/video.m4s?deadline=1&upsig=abc")
	if got := atomic.LoadInt32(&hits); got != 2 {
		t.Fatalf("不同地址 HEAD 次数 = %d，期望 2", got)
	}
}

// TestCheckURLReachableCachesFailure 验证失败结果同样被缓存
func TestCheckURLReachableCachesFailure(t *testing.T) {
	resetProbeCache()
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&hits, 1)
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()

	url := server.URL + "/expired.m4s"
	if checkURLReachable(context.Background(), url) {
		t.Fatal("403 应判定不可达")
	}
	if checkURLReachable(context.Background(), url) {
		t.Fatal("第二次仍应判定不可达")
	}
	if got := atomic.LoadInt32(&hits); got != 1 {
		t.Fatalf("HEAD 次数 = %d，期望 1（失败结果也走缓存）", got)
	}
}

// TestProbeCacheTrimsWhenFull 验证缓存超量时会裁剪
func TestProbeCacheTrimsWhenFull(t *testing.T) {
	resetProbeCache()
	for i := 0; i < probeCacheMax+32; i++ {
		writeProbeCache(string(rune('a'+i%26))+string(rune('0'+i%10))+string(rune(i)), true)
	}
	probeCache.mu.Lock()
	size := len(probeCache.items)
	probeCache.mu.Unlock()
	if size > probeCacheMax {
		t.Fatalf("缓存条目 = %d，超过上限 %d", size, probeCacheMax)
	}
}

// TestIsMcdnURL 验证只认 mcdn P2P 节点，形近域名不算
func TestIsMcdnURL(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want bool
	}{
		{"根域", "https://mcdn.bilivideo.cn/video.m4s", true},
		{"子域带端口", "https://xy1x2x3.mcdn.bilivideo.cn:8082/video.m4s", true},
		{"大写域名", "https://XY.MCDN.BILIVIDEO.CN/video.m4s", true},
		{"upos 不算", "https://upos-sz-mirrorcos.bilivideo.com/video.m4s", false},
		{"形近域名不算", "https://notmcdn.bilivideo.cn/video.m4s", false},
		{"空串", "", false},
	}
	for _, c := range cases {
		if got := isMcdnURL(c.raw); got != c.want {
			t.Errorf("%s: isMcdnURL(%q) = %v，期望 %v", c.name, c.raw, got, c.want)
		}
	}
}

// TestOrderTrackCandidates 验证非 mcdn 优先且排序稳定，只挪 mcdn
func TestOrderTrackCandidates(t *testing.T) {
	const (
		mcdn1  = "https://a.mcdn.bilivideo.cn:8082/v1.m4s"
		upos1  = "https://upos-sz-mirrorcos.bilivideo.com/v1.m4s"
		upos2  = "https://upos-sz-mirrorali.bilivideo.com/v1.m4s"
		mcdn2  = "https://b.mcdn.bilivideo.cn:8082/v1.m4s"
		direct = "https://cn-hbxy-cu-01.bilivideo.com/v1.m4s"
	)
	got := orderTrackCandidates(mcdn1, []string{upos1, mcdn2, upos2})
	want := []string{upos1, upos2, mcdn1, mcdn2}
	if len(got) != len(want) {
		t.Fatalf("候选数 = %d，期望 %d（%v）", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("第 %d 个候选 = %q，期望 %q（完整结果 %v）", i, got[i], want[i], got)
		}
	}

	// 全非 mcdn 时顺序原样保留
	got = orderTrackCandidates(direct, []string{upos1, upos2})
	if got[0] != direct || got[1] != upos1 || got[2] != upos2 {
		t.Fatalf("全非 mcdn 时顺序被改变: %v", got)
	}

	// 空输入不产生空串候选
	if got := orderTrackCandidates("", nil); len(got) != 0 {
		t.Fatalf("空输入应返回空切片，实际 %v", got)
	}
}

// TestPickTrackURLPrefersNonMcdn 验证跳过探测时不会把 mcdn 死链下发给客户端
//
// baseUrl 落在 mcdn 上时播放器直接 502，CLI 房主直链就是这样挂的
func TestPickTrackURLPrefersNonMcdn(t *testing.T) {
	track := &DashMediaTrack{
		BaseURL:   "https://xy1.mcdn.bilivideo.cn:8082/video.m4s",
		BackupURL: []string{"https://upos-sz-mirrorcos.bilivideo.com/video.m4s"},
	}
	if got := PickTrackURL(track); got != "https://upos-sz-mirrorcos.bilivideo.com/video.m4s" {
		t.Fatalf("应优先选非 mcdn 候选，实际 %q", got)
	}

	// 全是 mcdn 时退回第一个
	onlyMcdn := &DashMediaTrack{
		BaseURL:   "https://a.mcdn.bilivideo.cn:8082/video.m4s",
		BackupURL: []string{"https://b.mcdn.bilivideo.cn:8082/video.m4s"},
	}
	if got := PickTrackURL(onlyMcdn); got != "https://a.mcdn.bilivideo.cn:8082/video.m4s" {
		t.Fatalf("全 mcdn 时应退回 baseUrl，实际 %q", got)
	}

	// http 地址要升级成 https，否则被 Mixed Content 拦截
	httpTrack := &DashMediaTrack{BaseURL: "http://upos-sz-mirrorcos.bilivideo.com/video.m4s"}
	if got := PickTrackURL(httpTrack); got != "https://upos-sz-mirrorcos.bilivideo.com/video.m4s" {
		t.Fatalf("http 地址应升级为 https，实际 %q", got)
	}

	if got := PickTrackURL(nil); got != "" {
		t.Fatalf("nil 轨道应返回空串，实际 %q", got)
	}
}

// TestFindReachableMediaURLStillProbes 验证排序不影响可达性结论
func TestFindReachableMediaURLStillProbes(t *testing.T) {
	resetProbeCache()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	got, ok := FindReachableMediaURL(context.Background(), MediaTrackCandidate{
		BaseURL:   server.URL + "/video.m4s?sig=1",
		BackupURL: []string{server.URL + "/video.m4s?sig=2"},
	})
	if !ok || got == "" {
		t.Fatalf("可达地址应被选中，got=%q ok=%v", got, ok)
	}
}

// TestTrackCandidateURLs 验证候选表去重、https 升级、非 mcdn 优先
//
// 这张表是 CLI 代理换节点的数据来源，丢一条就少一个可用节点
func TestTrackCandidateURLs(t *testing.T) {
	track := &DashMediaTrack{
		BaseURL: "http://a.mcdn.bilivideo.cn:8082/v.m4s",
		BackupURL: []string{
			"http://upos-sz-mirrorcos.bilivideo.com/v.m4s",
			"http://upos-sz-mirrorcos.bilivideo.com/v.m4s", // 重复项
			"",
			"http://upos-sz-mirrorali.bilivideo.com/v.m4s",
		},
	}
	got := TrackCandidateURLs(track)
	want := []string{
		"https://upos-sz-mirrorcos.bilivideo.com/v.m4s",
		"https://upos-sz-mirrorali.bilivideo.com/v.m4s",
		// mcdn 不在 https 白名单内，保留原协议；它只作代理回退，由 CLI 直接请求
		"http://a.mcdn.bilivideo.cn:8082/v.m4s",
	}
	if len(got) != len(want) {
		t.Fatalf("候选数 = %d，期望 %d（%v）", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("第 %d 个候选 = %q，期望 %q（完整结果 %v）", i, got[i], want[i], got)
		}
	}

	if got := TrackCandidateURLs(nil); got != nil {
		t.Fatalf("nil 轨道应返回 nil，实际 %v", got)
	}
	if got := TrackCandidateURLs(&DashMediaTrack{}); len(got) != 0 {
		t.Fatalf("空轨道应返回空，实际 %v", got)
	}
}
