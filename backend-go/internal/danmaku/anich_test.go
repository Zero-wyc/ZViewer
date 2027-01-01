package danmaku

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"

	"zviewer/backend/internal/anich"
)

// AniCh 弹幕源测试：用夹具回放 /check/api、搜索、分集、弹幕三类 protobuf 响应，
// 覆盖字段映射、缓存、翻页与边界值

const anichTestConfig = `{
  "baseUrl": "https://anich.test",
  "bilibiliApiUrl": "https://dm.bili.test",
  "qqVideoApiUrl": "https://dm.qq.test",
  "dandanApiUrl": "https://dandan.test",
  "apis": ["https://anich.test"]
}`

// anichStubReply 是按 host + requestURI 精确匹配的响应
type anichStubReply struct {
	status int
	body   []byte
}

// anichStub 是可编排的 AniCh 上游替身
type anichStub struct {
	mu           sync.Mutex
	fixtures     map[string][]byte
	danmakuPages map[string][]byte
	danmakuFail  map[string]int // skip -> HTTP 状态码，用于模拟翻页失败
	static       map[string]anichStubReply
	requests     []string
}

func readAnichDanmakuFixture(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatalf("读取夹具 %s 失败: %v", name, err)
	}
	return raw
}

func (s *anichStub) RoundTrip(req *http.Request) (*http.Response, error) {
	s.mu.Lock()
	s.requests = append(s.requests, req.URL.RequestURI())
	s.mu.Unlock()

	// 首次配置发现先打 defaultBootstrap 域名，与配置里的 baseUrl 无关
	if req.URL.Path == "/check/api" {
		return anichStubResponse(req, http.StatusOK, []byte(anichTestConfig)), nil
	}
	if reply, ok := s.static[req.URL.Host+req.URL.RequestURI()]; ok {
		return anichStubResponse(req, reply.status, reply.body), nil
	}
	if req.URL.Host != "anich.test" {
		return anichStubResponse(req, http.StatusNotFound, []byte("not found")), nil
	}
	switch req.URL.Path {
	case "/bangumi/search":
		return anichStubResponse(req, http.StatusOK, s.fixtures["anich-search.bin"]), nil
	case "/bangumi/episodes/32339":
		return anichStubResponse(req, http.StatusOK, s.fixtures["anich-episodes.bin"]), nil
	case "/bangumi/detail/32339":
		return anichStubResponse(req, http.StatusOK, s.fixtures["anich-detail.json"]), nil
	case "/danmaku":
		skip := req.URL.Query().Get("skip")
		if status, ok := s.danmakuFail[skip]; ok {
			return anichStubResponse(req, status, []byte(`{"error":true,"message":"boom"}`)), nil
		}
		return anichStubResponse(req, http.StatusOK, s.danmakuPages[skip]), nil
	}
	if strings.HasPrefix(req.URL.Path, "/bangumi/episodes/") {
		// 未准备的番剧返回空响应，走"无分集占位"分支
		return anichStubResponse(req, http.StatusOK, nil), nil
	}
	return anichStubResponse(req, http.StatusNotFound, []byte("not found")), nil
}

func anichStubResponse(req *http.Request, status int, body []byte) *http.Response {
	return &http.Response{
		StatusCode: status,
		Body:       io.NopCloser(bytes.NewReader(body)),
		Header:     http.Header{"Content-Type": []string{"application/octet-stream"}},
		Request:    req,
	}
}

// setupAnichProvider 装好夹具与替身，返回 provider 与 stub；每个测试独立缓存
func setupAnichProvider(t *testing.T, stub *anichStub) *anichProvider {
	t.Helper()
	if stub.fixtures == nil {
		stub.fixtures = map[string][]byte{
			"anich-search.bin":   readAnichDanmakuFixture(t, "anich-search.bin"),
			"anich-episodes.bin": readAnichDanmakuFixture(t, "anich-episodes.bin"),
			"anich-detail.json":  readAnichDanmakuFixture(t, "anich-detail.json"),
		}
	}
	if stub.danmakuPages == nil {
		stub.danmakuPages = map[string][]byte{
			"0": readAnichDanmakuFixture(t, "anich-danmaku.bin"),
		}
	}
	restore := anich.SetTransport(stub)
	t.Cleanup(restore)
	return newAnichProvider(anich.NewClient())
}

// countRequests 统计命中指定路径的请求
func (s *anichStub) countRequests(prefix string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for _, uri := range s.requests {
		if strings.HasPrefix(uri, prefix) {
			count++
		}
	}
	return count
}

func TestAniChDanmakuSearch(t *testing.T) {
	stub := &anichStub{}
	provider := setupAnichProvider(t, stub)

	results, err := provider.Search(context.Background(), "葬送的芙莉莲", Context{})
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(results) != 3 {
		t.Fatalf("搜索结果数 = %d，期望 3", len(results))
	}
	first := results[0]
	if first.ID != "37654" || first.Title != "葬送的芙莉莲 第二季" || first.Source != "anich" {
		t.Errorf("首条 = %+v", first)
	}
	const firstCover = "https://wework.qpic.cn/wwpic3az/258217_0u07u6OsQG-aNNO_1768606240/300"
	if first.Cover == nil || *first.Cover != firstCover {
		t.Errorf("首条封面 = %v", first.Cover)
	}
	if first.Description == nil || !strings.HasPrefix(*first.Description, "2026/剧情") {
		t.Errorf("首条简介 = %v", first.Description)
	}
	if first.Extra["bangumiId"] != uint32(37654) {
		t.Errorf("首条 extra = %v", first.Extra)
	}
	if results[2].ID != "32339" || results[2].Title != "葬送的芙莉莲" {
		t.Errorf("末条 = %+v", results[2])
	}

	if hits := stub.countRequests("/bangumi/search"); hits != 1 {
		t.Errorf("首次搜索应只请求上游 1 次，实际 %d", hits)
	}
	// 缓存命中后不再发请求
	if _, err := provider.Search(context.Background(), "葬送的芙莉莲", Context{}); err != nil {
		t.Fatalf("二次搜索失败: %v", err)
	}
	if hits := stub.countRequests("/bangumi/search"); hits != 1 {
		t.Errorf("缓存命中后上游搜索请求数 = %d，期望 1", hits)
	}
	// 空关键词不请求上游
	empty, err := provider.Search(context.Background(), "  ", Context{})
	if err != nil || len(empty) != 0 {
		t.Errorf("空关键词 = %v, err=%v", empty, err)
	}
	if hits := stub.countRequests("/bangumi/search"); hits != 1 {
		t.Errorf("空关键词不应请求上游，实际 %d", hits)
	}
}

func TestAniChDanmakuEpisodes(t *testing.T) {
	stub := &anichStub{}
	provider := setupAnichProvider(t, stub)

	episodes, err := provider.Episodes(context.Background(), "32339", Context{})
	if err != nil {
		t.Fatalf("取分集失败: %v", err)
	}
	if len(episodes) != 28 {
		t.Fatalf("分集数 = %d，期望 28", len(episodes))
	}
	first := episodes[0]
	if first.ID != "32339-1" || first.Title != "冒险的终点" || first.EpisodeNumber != 1 {
		t.Errorf("首集 = %+v", first)
	}
	if first.PlaybackParams["bangumiId"] != uint32(32339) || first.PlaybackParams["episode"] != uint32(1) {
		t.Errorf("首集回放参数 = %v", first.PlaybackParams)
	}
	if first.PlaybackParams["duration"] != uint32(1560) {
		t.Errorf("首集时长 = %v", first.PlaybackParams["duration"])
	}
	if first.PlaybackParams["bangumiTitle"] != "葬送的芙莉莲" || first.PlaybackParams["bgmSubjectId"] != "400602" {
		t.Errorf("首集标题/番剧映射 = %v", first.PlaybackParams)
	}
	sites, ok := first.PlaybackParams["sites"].([]anich.Site)
	if !ok || len(sites) != 9 {
		t.Fatalf("首集 sites = %v", first.PlaybackParams["sites"])
	}
	if sites[0].Site != "tmdb" || sites[0].ID != "tv_3946240" {
		t.Errorf("首集首个 site = %+v", sites[0])
	}
	found := map[string]string{}
	for _, site := range sites {
		found[site.Site] = site.ID
	}
	for site, want := range map[string]string{
		"bili_cid": "1339446971",
		"qq":       "mzc00200wo6sr9q/l4100oh6xb3",
		"bangumi":  "1227087",
	} {
		if found[site] != want {
			t.Errorf("首集 site %s = %q，期望 %q", site, found[site], want)
		}
	}
	if last := episodes[27]; last.ID != "32339-28" || last.EpisodeNumber != 28 {
		t.Errorf("末集 = %+v", last)
	}

	// 分集缓存：重复请求不再打上游
	if _, err := provider.Episodes(context.Background(), "32339", Context{}); err != nil {
		t.Fatalf("二次取分集失败: %v", err)
	}
	if hits := stub.countRequests("/bangumi/episodes/32339"); hits != 1 {
		t.Errorf("分集上游请求数 = %d，期望 1", hits)
	}

	t.Run("空分集占位", func(t *testing.T) {
		placeholder, err := provider.Episodes(context.Background(), "99999", Context{})
		if err != nil {
			t.Fatalf("空分集应回落占位: %v", err)
		}
		if len(placeholder) != 1 {
			t.Fatalf("占位分集数 = %d，期望 1", len(placeholder))
		}
		ep := placeholder[0]
		if ep.ID != "99999-1" || ep.Title != "第 1 集" || ep.EpisodeNumber != 1 {
			t.Errorf("占位集 = %+v", ep)
		}
		if ep.PlaybackParams["bangumiId"] != uint32(99999) || ep.PlaybackParams["episode"] != uint32(1) {
			t.Errorf("占位集参数 = %v", ep.PlaybackParams)
		}
		if sites, ok := ep.PlaybackParams["sites"].([]anich.Site); !ok || len(sites) != 0 {
			t.Errorf("占位集 sites = %v", ep.PlaybackParams["sites"])
		}
	})

	t.Run("非法番剧 ID", func(t *testing.T) {
		for _, identifier := range []string{"abc", "0", "", "  "} {
			if _, err := provider.Episodes(context.Background(), identifier, Context{}); err == nil || err.Error() != "无法解析 AniCh 番剧 ID" {
				t.Errorf("identifier=%q 错误 = %v", identifier, err)
			}
		}
	})
}

func TestAniChDanmakuFetch(t *testing.T) {
	stub := &anichStub{}
	provider := setupAnichProvider(t, stub)

	episode := Episode{PlaybackParams: map[string]any{"bangumiId": uint32(32339), "episode": uint32(1)}}
	items, err := provider.Danmaku(context.Background(), episode, Context{})
	if err != nil {
		t.Fatalf("取弹幕失败: %v", err)
	}
	if len(items) != 12 {
		t.Fatalf("弹幕数 = %d，期望 12", len(items))
	}
	first := items[0]
	if first.ID != "65ba5d581e4e93e131a99988" || first.Content != "ki米弄，拿码一哇" ||
		first.Time != 854 || first.Mode != modeScroll || first.Color != 0xff00a0 || first.Size != 25 {
		t.Errorf("首条 = %+v", first)
	}
	// 缺省颜色回白色
	second := items[1]
	if second.ID != "65ba5d581e4e93e131a9998b" || second.Content != "地方" ||
		second.Time != 48 || second.Color != 0xffffff || second.Mode != modeScroll {
		t.Errorf("次条 = %+v", second)
	}

	// 夹具游标 12 → 第一次 skip=0、第二次 skip=12（空页），共 2 次请求
	if hits := stub.countRequests("/danmaku?bangumi=32339&episode=1&skip=0"); hits != 1 {
		t.Errorf("首页请求数 = %d，期望 1", hits)
	}
	if hits := stub.countRequests("/danmaku?bangumi=32339&episode=1&skip=12"); hits != 1 {
		t.Errorf("第二页请求数 = %d，期望 1", hits)
	}

	// 缓存：同集二次调用不再打上游；字符串形式的参数命中同一缓存键
	stringEpisode := Episode{PlaybackParams: map[string]any{"bangumiId": "32339", "episode": float64(1)}}
	cached, err := provider.Danmaku(context.Background(), stringEpisode, Context{})
	if err != nil || len(cached) != 12 {
		t.Fatalf("缓存命中失败: %v, len=%d", err, len(cached))
	}
	if hits := stub.countRequests("/danmaku"); hits != 2 {
		t.Errorf("弹幕上游请求总数 = %d，期望 2", hits)
	}
}

func TestAniChDanmakuParamErrors(t *testing.T) {
	stub := &anichStub{}
	provider := setupAnichProvider(t, stub)

	cases := []struct {
		name   string
		params map[string]any
		want   string
	}{
		{name: "缺番剧 ID", params: map[string]any{"episode": 1}, want: "缺少 AniCh 番剧 ID"},
		{name: "缺集数", params: map[string]any{"bangumiId": 32339}, want: "缺少 AniCh 集数"},
		{name: "全缺", params: map[string]any{}, want: "缺少 AniCh 番剧 ID"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := provider.Danmaku(context.Background(), Episode{PlaybackParams: c.params}, Context{})
			if err == nil || err.Error() != c.want {
				t.Errorf("错误 = %v，期望 %s", err, c.want)
			}
		})
	}
	if hits := stub.countRequests("/danmaku"); hits != 0 {
		t.Errorf("参数非法不应请求上游，实际 %d", hits)
	}
}

// 用 protowire 手工拼 protobuf，覆盖模式/颜色/空文本/未知字段等边界
func anichWireString(num protowire.Number, value string) []byte {
	return protowire.AppendString(protowire.AppendTag(nil, num, protowire.BytesType), value)
}

func anichWireVarint(num protowire.Number, value uint64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(nil, num, protowire.VarintType), value)
}

func anichWireDouble(num protowire.Number, value float64) []byte {
	return protowire.AppendFixed64(protowire.AppendTag(nil, num, protowire.Fixed64Type), math.Float64bits(value))
}

func TestAniChDanmakuMapping(t *testing.T) {
	join := func(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
	// 空白文本：过滤
	blank := join(
		anichWireString(1, "blank"),
		anichWireString(4, "   "),
		anichWireDouble(6, 1.5),
		anichWireVarint(7, 1),
	)
	// 顶部弹幕 + 3 位缩写颜色
	top := join(
		anichWireString(1, "top"),
		anichWireString(2, "#abc"),
		anichWireString(4, "顶部弹幕"),
		anichWireDouble(6, 12.5),
		anichWireVarint(7, 2),
	)
	// 缺 id、非法颜色、缺时间：id 现造、颜色回白、时间 0；类型 3 按滚动
	odd := join(
		anichWireString(2, "oops"),
		anichWireString(4, "无色"),
		anichWireVarint(7, 3),
	)
	// 未知字段 8 与合法滚动弹幕一起出现：未知字段跳过
	unknown := join(
		anichWireString(1, "scroll"),
		anichWireString(4, "未知字段保留"),
		anichWireDouble(6, 30),
		anichWireVarint(7, 1),
		anichWireString(8, "ignored"),
	)
	pageOne := join(
		anichWireString(1, string(blank)),
		anichWireString(1, string(top)),
		anichWireString(1, string(odd)),
		anichWireString(1, string(unknown)),
		anichWireVarint(2, 0),
	)

	stub := &anichStub{danmakuPages: map[string][]byte{"0": pageOne}}
	restore := anich.SetTransport(stub)
	t.Cleanup(restore)
	provider := newAnichProvider(anich.NewClient())

	items, err := provider.Danmaku(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": float64(32339), "episode": float64(2)},
	}, Context{})
	if err != nil {
		t.Fatalf("取弹幕失败: %v", err)
	}
	if len(items) != 3 {
		t.Fatalf("弹幕数 = %d，期望 3（空白文本被过滤）: %+v", len(items), items)
	}
	if got := items[0]; got.ID != "top" || got.Content != "顶部弹幕" || got.Time != 12.5 ||
		got.Mode != modeTop || got.Color != 0xaabbcc || got.Size != 25 {
		t.Errorf("顶部弹幕 = %+v", got)
	}
	if got := items[1]; got.Content != "无色" || got.Time != 0 || got.Mode != modeScroll ||
		got.Color != 0xffffff || got.ID == "" {
		t.Errorf("缺省字段弹幕 = %+v", got)
	}
	if got := items[2]; got.ID != "scroll" || got.Content != "未知字段保留" || got.Time != 30 || got.Mode != modeScroll {
		t.Errorf("滚动弹幕 = %+v", got)
	}
}

func TestAniChDanmakuParseError(t *testing.T) {
	stub := &anichStub{danmakuPages: map[string][]byte{"0": {0xff, 0xff}}}
	restore := anich.SetTransport(stub)
	t.Cleanup(restore)
	provider := newAnichProvider(anich.NewClient())

	_, err := provider.Danmaku(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": uint32(32339), "episode": uint32(1)},
	}, Context{})
	if err == nil || !strings.Contains(err.Error(), "AniCh 弹幕响应解析失败") {
		t.Errorf("非法 protobuf 错误 = %v", err)
	}
}

func TestAniChDanmakuPartialPageFailure(t *testing.T) {
	// 首页正常、第二页 500：保留第一页结果，不让翻页失败丢整集弹幕
	stub := &anichStub{
		danmakuPages: map[string][]byte{"0": readAnichDanmakuFixture(t, "anich-danmaku.bin")},
		danmakuFail:  map[string]int{"12": http.StatusInternalServerError},
	}
	restore := anich.SetTransport(stub)
	t.Cleanup(restore)
	provider := newAnichProvider(anich.NewClient())

	items, err := provider.Danmaku(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": uint32(32339), "episode": uint32(1)},
	}, Context{})
	if err != nil {
		t.Fatalf("翻页失败不应返回错误: %v", err)
	}
	if len(items) != 12 {
		t.Errorf("保留弹幕数 = %d，期望 12", len(items))
	}
	if hits := stub.countRequests("/danmaku?bangumi=32339&episode=1&skip=12"); hits != 1 {
		t.Errorf("第二页请求数 = %d，期望 1", hits)
	}
}

func TestAniChDanmakuRateLimit(t *testing.T) {
	// 首页 429：返回 ErrRateLimited 语义的错误，弹幕层不吞限流
	stub := &anichStub{
		danmakuPages: map[string][]byte{},
		danmakuFail:  map[string]int{"0": http.StatusTooManyRequests},
	}
	restore := anich.SetTransport(stub)
	t.Cleanup(restore)
	provider := newAnichProvider(anich.NewClient())

	_, err := provider.Danmaku(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": uint32(32339), "episode": uint32(1)},
	}, Context{})
	if !errors.Is(err, anich.ErrRateLimited) {
		t.Errorf("429 错误 = %v，期望 ErrRateLimited", err)
	}
}

func TestAniChSingleKeywordSearcher(t *testing.T) {
	var provider Provider = newAnichProvider(nil)
	single, ok := provider.(SingleKeywordSearcher)
	if !ok {
		t.Fatal("anichProvider 应实现 SingleKeywordSearcher")
	}
	if !single.SingleKeywordOnly() {
		t.Error("AniCh 应只搜原始关键词")
	}
}

func TestParseAnichColor(t *testing.T) {
	cases := map[string]int{
		"#ff00a0":  0xff00a0,
		"FF00A0":   0xff00a0,
		"#abc":     0xaabbcc,
		"":         0xffffff,
		"#":        0xffffff,
		"#gggggg":  0xffffff,
		"#12":      0xffffff,
		"#1234567": 0xffffff,
	}
	for raw, want := range cases {
		if got := parseAnichColor(raw); got != want {
			t.Errorf("parseAnichColor(%q) = %#06x，期望 %#06x", raw, got, want)
		}
	}
}

func TestMapAnichMode(t *testing.T) {
	cases := map[uint32]int{0: modeScroll, 1: modeScroll, 2: modeTop, 3: modeScroll}
	for raw, want := range cases {
		if got := mapAnichMode(raw); got != want {
			t.Errorf("mapAnichMode(%d) = %d，期望 %d", raw, got, want)
		}
	}
}
