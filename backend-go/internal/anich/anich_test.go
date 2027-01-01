package anich

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"zviewer/backend/internal/anisubs"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func stubResponse(req *http.Request, status int, body []byte, contentType string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Body:       io.NopCloser(bytes.NewReader(body)),
		Header:     http.Header{"Content-Type": []string{contentType}},
		Request:    req,
	}
}

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatalf("读取 fixture %s 失败: %v", name, err)
	}
	return data
}

const fixtureConfigJSON = `{
  "baseUrl": "https://anich.test",
  "bilibiliApiUrl": "https://dm.bili.test",
  "qqVideoApiUrl": "https://dm.qq.test",
  "dandanApiUrl": "https://dandan.test",
  "apis": ["https://anich.test", "https://backup.anich.test"]
}`

func TestDecodeSearch(t *testing.T) {
	items, err := DecodeSearchResponse(readFixture(t, "search.bin"))
	if err != nil {
		t.Fatalf("解码搜索响应失败: %v", err)
	}
	if len(items) != 3 {
		t.Fatalf("搜索结果条数 = %d，期望 3", len(items))
	}
	first := items[0]
	if first.ID != 37654 || first.Title != "葬送的芙莉莲 第二季" {
		t.Errorf("首条 = %+v", first)
	}
	if first.Episode != 38 || first.EpisodesTotal != 10 || first.Status != "finale" {
		t.Errorf("首条字段 = %+v", first)
	}
	if !strings.HasPrefix(first.Image, "https://wework.qpic.cn/") {
		t.Errorf("封面 = %q", first.Image)
	}
	if first.Tagline != "2026/剧情/治愈/日本/奇幻/动画/冒险/催泪/动作冒险/漫画改/TV" {
		t.Errorf("tagline = %q", first.Tagline)
	}
	if first.Date <= 0 {
		t.Errorf("date 未解码: %v", first.Date)
	}
	last := items[2]
	if last.ID != 32339 || last.Title != "葬送的芙莉莲" || last.Tagline != "花海盛开，故人归来" {
		t.Errorf("末条 = %+v", last)
	}
}

func TestDecodeEpisodes(t *testing.T) {
	episodes, err := DecodeEpisodesResponse(readFixture(t, "episodes.bin"))
	if err != nil {
		t.Fatalf("解码分集响应失败: %v", err)
	}
	if len(episodes) != 28 {
		t.Fatalf("分集数 = %d，期望 28", len(episodes))
	}
	first := episodes[0]
	if first.Sort != 1 || !first.Status || first.Title != "冒险的终点" {
		t.Errorf("首集 = %+v", first)
	}
	if first.Duration != 1560 || first.OpStart != 6173 || first.OpEnd != 89923 || first.EdStart != 1460711 || first.EdEnd != 1548465 {
		t.Errorf("首集时长/片头片尾 = %+v", first)
	}
	if len(first.Sites) == 0 {
		t.Fatalf("首集 sites 为空")
	}
	sites := make(map[string]string, len(first.Sites))
	for _, site := range first.Sites {
		sites[site.Site] = site.ID
	}
	if sites["bili"] != "BV18j411i7iu" || sites["bili_cid"] != "1339446971" {
		t.Errorf("B站映射 = %+v", sites)
	}
	if sites["qq"] != "mzc00200wo6sr9q/l4100oh6xb3" || sites["bangumi"] != "1227087" {
		t.Errorf("QQ/弹弹映射 = %+v", sites)
	}
	if len(first.Ratings) == 0 {
		t.Errorf("首集评分未解码")
	}
	last := episodes[27]
	if last.Sort != 28 || last.Title != "因为下次再见时会很难为情" {
		t.Errorf("末集 = %+v", last)
	}
}

func TestDecodeVodAndJSONArray(t *testing.T) {
	rawJSON := readFixture(t, "vod.json")
	raw, err := decodeProtoBody(rawJSON)
	if err != nil {
		t.Fatalf("JSON 数字数组转字节失败: %v", err)
	}
	if len(raw) == 0 || raw[0] == '[' {
		t.Fatalf("转换后仍不是 protobuf 字节")
	}
	// 已经是裸 protobuf 时应原样返回
	passthrough, err := decodeProtoBody(raw)
	if err != nil || !bytes.Equal(passthrough, raw) {
		t.Fatalf("裸 protobuf 透传失败: %v", err)
	}
	items, err := DecodeVodResponse(raw)
	if err != nil {
		t.Fatalf("解码线路响应失败: %v", err)
	}
	if len(items) != 46 {
		t.Fatalf("线路数 = %d，期望 46", len(items))
	}
	first := items[0]
	if first.Caption != "先行 · 720P" || first.From != "yk-27" {
		t.Errorf("首条线路 = %+v", first)
	}
	nonzero := 0
	for _, item := range items {
		if item.URL == "" {
			t.Errorf("存在空 url 条目: %+v", item)
		}
		if item.Sort != 0 {
			nonzero++
		}
		if _, err := DecodeVodURL(item.URL); err != nil {
			t.Errorf("第 %d 条 URL 解码失败: %v", nonzero, err)
		}
	}
	if _, err := decodeProtoBody([]byte(`[]`)); err != nil {
		t.Errorf("空数字数组应合法: %v", err)
	}
	if _, err := decodeProtoBody([]byte(`[1, 300]`)); err == nil {
		t.Errorf("字节越界应报错")
	}
	if _, err := decodeProtoBody([]byte(`{"error":true,"message":"unauthorized"}`)); err == nil || !strings.Contains(err.Error(), "unauthorized") {
		t.Errorf("业务错误 JSON 应解析出 message，实际 %v", err)
	}
	if _, err := decodeProtoBody([]byte(`[1, "x"]`)); err == nil {
		t.Errorf("非法数字数组应报错")
	}
}

func TestDecodeVodURL(t *testing.T) {
	items, err := DecodeVodResponse(mustVodBytes(t))
	if err != nil {
		t.Fatalf("解码线路失败: %v", err)
	}
	decoded := 0
	for _, item := range items {
		url, err := DecodeVodURL(item.URL)
		if err != nil {
			t.Fatalf("真实样本解码失败: %v", err)
		}
		if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
			t.Fatalf("解码结果不是 HTTP URL: %q", url)
		}
		decoded++
	}
	if decoded != 46 {
		t.Fatalf("解码成功条数 = %d，期望 46", decoded)
	}
	first, err := DecodeVodURL(items[0].URL)
	if err != nil || !strings.HasPrefix(first, "https://static.yximgs.com/") {
		t.Errorf("首条解码 = %q, err=%v", first, err)
	}

	if _, err := DecodeVodURL(""); err == nil {
		t.Errorf("空串应失败")
	}
	if _, err := DecodeVodURL("abc"); err == nil {
		t.Errorf("过短串应失败")
	}
	if _, err := DecodeVodURL("!!!!"); err == nil {
		t.Errorf("非法 base64 应失败")
	}
	// 构造一个解码后是 ftp:// 的混淆串
	encoded := encodeObfuscated("ftp://example.com/a.mp4")
	if _, err := DecodeVodURL(encoded); err == nil {
		t.Errorf("非 http(s) 应失败")
	}
}

func encodeObfuscated(raw string) string {
	// 在 base64 串第 4 个字符处插入一个垃圾字符
	encoded := base64.RawURLEncoding.EncodeToString([]byte(raw))
	if len(encoded) < 3 {
		return encoded
	}
	return encoded[:3] + "*" + encoded[3:]
}

func mustVodBytes(t *testing.T) []byte {
	t.Helper()
	raw, err := decodeProtoBody(readFixture(t, "vod.json"))
	if err != nil {
		t.Fatalf("准备线路字节失败: %v", err)
	}
	return raw
}

func TestRankVodLines(t *testing.T) {
	lines := []VodLine{
		{Title: "标清-其他", Quality: 1, Advance: false, Format: anisubs.FormatUnknown},
		{Title: "720P-MP4", Quality: 2, Advance: false, Format: anisubs.FormatMP4},
		{Title: "1080P-先行-HLS", Quality: 3, Advance: true, Format: anisubs.FormatHLS},
		{Title: "1080P-HLS-1", Quality: 3, Advance: false, Format: anisubs.FormatHLS},
		{Title: "1080P-HLS-2", Quality: 3, Advance: false, Format: anisubs.FormatHLS},
		{Title: "1080P-MP4", Quality: 3, Advance: false, Format: anisubs.FormatMP4},
	}
	ranked := RankVodLines(lines)
	got := make([]string, len(ranked))
	for i, line := range ranked {
		got[i] = line.Title
	}
	want := []string{"1080P-MP4", "1080P-HLS-1", "1080P-HLS-2", "1080P-先行-HLS", "720P-MP4", "标清-其他"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("排序结果 = %v，期望 %v", got, want)
	}
}

func TestQualityAndAdvanceDetection(t *testing.T) {
	cases := []struct {
		caption string
		title   string
		quality int
		advance bool
	}{
		{"先行 · 720P", "总集篇 1920x926", 2, true},
		{"全集(全高清-1080P)", "剧场版 1920x1080", 3, false},
		{"全集 · 4K", "2160P", 3, false},
		{"全集 · 蓝光", "", 3, false},
		{"预告", "", 1, true},
		{"全集", "", 1, false},
	}
	for _, c := range cases {
		text := c.caption + " " + c.title
		if got := qualityTier(text); got != c.quality {
			t.Errorf("qualityTier(%q) = %d，期望 %d", text, got, c.quality)
		}
		if got := isAdvanceLine(text); got != c.advance {
			t.Errorf("isAdvanceLine(%q) = %v，期望 %v", text, got, c.advance)
		}
	}
}

func TestConfigFailoverAndStale(t *testing.T) {
	clock := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	restoreBootstrap := defaultBootstrap
	defaultBootstrap = []string{"https://bad.test", "https://good.test"}
	t.Cleanup(func() { defaultBootstrap = restoreBootstrap })

	var mu sync.Mutex
	failConfig := false
	requests := map[string]int{}
	restore := SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		mu.Lock()
		requests[req.URL.Host]++
		fail := failConfig
		mu.Unlock()
		if fail {
			return stubResponse(req, http.StatusServiceUnavailable, []byte("down"), "text/plain"), nil
		}
		switch req.URL.Host {
		case "bad.test":
			return nil, errors.New("connection refused")
		case "good.test":
			return stubResponse(req, http.StatusOK, []byte(fixtureConfigJSON), "application/json"), nil
		default:
			return stubResponse(req, http.StatusNotFound, []byte("not found"), "text/plain"), nil
		}
	}))
	t.Cleanup(restore)

	client := NewClient()
	client.now = func() time.Time { return clock }

	cfg, err := client.CurrentConfig(context.Background())
	if err != nil {
		t.Fatalf("首次取配置失败: %v", err)
	}
	if cfg.BaseURL != "https://anich.test" {
		t.Fatalf("baseUrl = %q", cfg.BaseURL)
	}
	if requests["bad.test"] != 1 || requests["good.test"] != 1 {
		t.Fatalf("bootstrap 切换请求数 = %v", requests)
	}
	if len(cfg.APIS) != 2 || cfg.APIS[0] != "https://anich.test" || cfg.APIS[1] != "https://backup.anich.test" {
		t.Fatalf("apis 归一化 = %v", cfg.APIS)
	}

	// TTL 内不再请求
	if _, err := client.CurrentConfig(context.Background()); err != nil {
		t.Fatalf("缓存配置读取失败: %v", err)
	}
	if requests["good.test"] != 1 {
		t.Fatalf("TTL 内不应刷新配置，请求数 = %v", requests)
	}

	// 过期后刷新失败，沿用旧配置
	mu.Lock()
	failConfig = true
	mu.Unlock()
	clock = clock.Add(16 * time.Minute)
	stale, err := client.CurrentConfig(context.Background())
	if err != nil || stale.BaseURL != "https://anich.test" {
		t.Fatalf("stale 回退失败: cfg=%+v err=%v", stale, err)
	}

	// stale 窗口（24h）之外刷新失败应返回错误
	clock = clock.Add(25 * time.Hour)
	if _, err := client.CurrentConfig(context.Background()); err == nil {
		t.Fatalf("超过 stale 窗口仍成功，期望报错")
	}
}

func TestAPIsRotation(t *testing.T) {
	restoreBootstrap := defaultBootstrap
	defaultBootstrap = []string{"https://primary.test"}
	t.Cleanup(func() { defaultBootstrap = restoreBootstrap })

	searchBody := readFixture(t, "search.bin")
	primaryConfig := `{"baseUrl":"https://primary.test","apis":["https://primary.test","https://backup.anich.test"]}`
	var mu sync.Mutex
	backupHits := 0
	restore := SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		switch req.URL.Host {
		case "primary.test":
			if req.URL.Path == "/check/api" {
				return stubResponse(req, http.StatusOK, []byte(primaryConfig), "application/json"), nil
			}
			return stubResponse(req, http.StatusServiceUnavailable, []byte(`{"error":true,"message":"down"}`), "application/json"), nil
		case "backup.anich.test":
			if req.URL.Path == "/bangumi/search" {
				mu.Lock()
				backupHits++
				mu.Unlock()
				return stubResponse(req, http.StatusOK, searchBody, "application/octet-stream"), nil
			}
			return stubResponse(req, http.StatusNotFound, []byte("not found"), "text/plain"), nil
		default:
			return stubResponse(req, http.StatusNotFound, []byte("not found"), "text/plain"), nil
		}
	}))
	t.Cleanup(restore)

	client := NewClient()
	items, err := client.SearchBangumi(context.Background(), "葬送的芙莉莲")
	if err != nil {
		t.Fatalf("主域名 503 后切备用域名失败: %v", err)
	}
	if len(items) != 3 || backupHits != 1 {
		t.Fatalf("items=%d backupHits=%d", len(items), backupHits)
	}
}

func TestRateLimitCooldown(t *testing.T) {
	restoreBootstrap := defaultBootstrap
	defaultBootstrap = []string{"https://anich.test"}
	t.Cleanup(func() { defaultBootstrap = restoreBootstrap })

	clock := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	searchBody := readFixture(t, "search.bin")
	var mu sync.Mutex
	searchHits := 0
	limited := true
	restore := SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		switch req.URL.Path {
		case "/check/api":
			return stubResponse(req, http.StatusOK, []byte(fixtureConfigJSON), "application/json"), nil
		case "/bangumi/search":
			mu.Lock()
			searchHits++
			limitedNow := limited
			mu.Unlock()
			if limitedNow {
				return stubResponse(req, http.StatusTooManyRequests, []byte(`{"error":true,"message":"请求过于频繁，请10秒后再试"}`), "application/json"), nil
			}
			return stubResponse(req, http.StatusOK, searchBody, "application/octet-stream"), nil
		default:
			return stubResponse(req, http.StatusNotFound, []byte("not found"), "text/plain"), nil
		}
	}))
	t.Cleanup(restore)

	client := NewClient()
	client.now = func() time.Time { return clock }

	if _, err := client.SearchBangumi(context.Background(), "x"); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("首次 429 应返回 ErrRateLimited，实际 %v", err)
	}
	if searchHits != 1 {
		t.Fatalf("首次请求数 = %d", searchHits)
	}
	// 冷却期内不再打上游
	clock = clock.Add(5 * time.Second)
	if _, err := client.SearchBangumi(context.Background(), "x"); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("冷却期内应返回 ErrRateLimited，实际 %v", err)
	}
	if searchHits != 1 {
		t.Fatalf("冷却期内仍请求了上游，请求数 = %d", searchHits)
	}
	// 冷却结束后恢复
	mu.Lock()
	limited = false
	mu.Unlock()
	clock = clock.Add(6 * time.Second)
	items, err := client.SearchBangumi(context.Background(), "x")
	if err != nil || len(items) != 3 {
		t.Fatalf("冷却结束后请求失败: items=%d err=%v", len(items), err)
	}
	if searchHits != 2 {
		t.Fatalf("冷却结束后请求数 = %d，期望 2", searchHits)
	}
}

func newStubClient(t *testing.T, routes map[string]stubRoute) (*Client, *int) {
	t.Helper()
	restoreBootstrap := defaultBootstrap
	defaultBootstrap = []string{"https://anich.test"}
	t.Cleanup(func() { defaultBootstrap = restoreBootstrap })
	var mu sync.Mutex
	hits := 0
	restore := SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/check/api" {
			return stubResponse(req, http.StatusOK, []byte(fixtureConfigJSON), "application/json"), nil
		}
		route, ok := routes[req.URL.Path]
		if !ok {
			return stubResponse(req, http.StatusNotFound, []byte("not found"), "text/plain"), nil
		}
		mu.Lock()
		hits++
		mu.Unlock()
		return stubResponse(req, route.status, route.body, route.contentType), nil
	}))
	t.Cleanup(restore)
	return NewClient(), &hits
}

type stubRoute struct {
	status      int
	body        []byte
	contentType string
}

func TestProviderSearchAndEpisodes(t *testing.T) {
	client, hits := newStubClient(t, map[string]stubRoute{
		"/bangumi/search":         {http.StatusOK, readFixture(t, "search.bin"), "application/octet-stream"},
		"/bangumi/episodes/32339": {http.StatusOK, readFixture(t, "episodes.bin"), "application/octet-stream"},
		"/bangumi/episodes/99999": {http.StatusOK, []byte{}, "application/octet-stream"},
	})
	client.probeCount = 0
	provider := NewProvider(client)

	results, err := provider.Search(context.Background(), "葬送的芙莉莲")
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(results) != 3 {
		t.Fatalf("搜索结果数 = %d，期望 3", len(results))
	}
	first := results[0]
	if first.ID != "37654" || first.Title != "葬送的芙莉莲 第二季" || first.Source != SourceID {
		t.Errorf("首条搜索结果 = %+v", first)
	}
	if first.Cover == nil || first.Description == nil {
		t.Errorf("封面/简介未映射: %+v", first)
	}
	if _, err := provider.Search(context.Background(), "葬送的芙莉莲"); err != nil {
		t.Fatalf("缓存搜索失败: %v", err)
	}
	if *hits != 1 {
		t.Fatalf("搜索缓存未命中，上游请求数 = %d", *hits)
	}

	episodes, err := provider.Episodes(context.Background(), "32339")
	if err != nil {
		t.Fatalf("取分集失败: %v", err)
	}
	if len(episodes) != 28 {
		t.Fatalf("分集数 = %d，期望 28", len(episodes))
	}
	firstEpisode := episodes[0]
	if firstEpisode.ID != "32339-1" || firstEpisode.Title != "冒险的终点" || firstEpisode.EpisodeNumber != 1 {
		t.Errorf("首集 = %+v", firstEpisode)
	}
	if got, ok := ParamUint32(firstEpisode.PlaybackParams, "bangumiId"); !ok || got != 32339 {
		t.Errorf("bangumiId = %v ok=%v", got, ok)
	}
	if got, ok := ParamUint32(firstEpisode.PlaybackParams, "episode"); !ok || got != 1 {
		t.Errorf("episode = %v ok=%v", got, ok)
	}
	if firstEpisode.PlaybackParams["duration"] != uint32(1560) {
		t.Errorf("duration = %v", firstEpisode.PlaybackParams["duration"])
	}
	sites, ok := firstEpisode.PlaybackParams["sites"].([]Site)
	if !ok || len(sites) == 0 {
		t.Errorf("sites 未保留: %#v", firstEpisode.PlaybackParams["sites"])
	}
	for i := 1; i < len(episodes); i++ {
		if episodes[i].EpisodeNumber < episodes[i-1].EpisodeNumber {
			t.Fatalf("分集未按集号递增: %v", episodes)
		}
	}
	// 分集缓存：第二次请求不增加上游计数
	hitsBefore := *hits
	if _, err := provider.Episodes(context.Background(), "32339"); err != nil {
		t.Fatalf("缓存分集失败: %v", err)
	}
	if *hits != hitsBefore {
		t.Fatalf("分集缓存未命中，上游请求数 = %d", *hits)
	}

	// 空分集给一集占位
	placeholder, err := provider.Episodes(context.Background(), "99999")
	if err != nil {
		t.Fatalf("占位分集失败: %v", err)
	}
	if len(placeholder) != 1 || placeholder[0].ID != "99999-1" || placeholder[0].Title != "第 1 集" {
		t.Errorf("占位分集 = %+v", placeholder)
	}
	if _, err := provider.Episodes(context.Background(), "abc"); !errors.Is(err, ErrInvalidIdentifier) {
		t.Errorf("非法 identifier 应返回 ErrInvalidIdentifier，实际 %v", err)
	}
	if _, err := provider.Episodes(context.Background(), "0"); !errors.Is(err, ErrInvalidIdentifier) {
		t.Errorf("0 应返回 ErrInvalidIdentifier，实际 %v", err)
	}
}

func TestProviderPlaybackURL(t *testing.T) {
	vodJSON := readFixture(t, "vod.json")
	client, hits := newStubClient(t, map[string]stubRoute{
		"/vod/32339/1": {http.StatusOK, vodJSON, "application/json"},
	})
	client.probeCount = 0
	provider := NewProvider(client)

	episode := Episode{
		ID:    "32339-1",
		Title: "冒险的终点",
		PlaybackParams: map[string]any{
			"bangumiId": float64(32339),
			"episode":   float64(1),
		},
	}
	resolved, err := provider.PlaybackURL(context.Background(), episode)
	if err != nil {
		t.Fatalf("解析播放地址失败: %v", err)
	}
	expectedRaw, _ := decodeProtoBody(vodJSON)
	items, _ := DecodeVodResponse(expectedRaw)
	expected := RankVodLines(BuildVodLines(items))[0]
	if resolved.URL != expected.URL {
		t.Errorf("选中线路 = %q，期望排序第一条 %q", resolved.URL, expected.URL)
	}
	if !strings.HasPrefix(resolved.URL, "https://") {
		t.Errorf("播放地址不是 https: %q", resolved.URL)
	}
	if *hits != 1 {
		t.Errorf("上游请求数 = %d，期望 1", *hits)
	}

	// 字符串/整数形态的播放参数也兼容
	if _, err := provider.PlaybackURL(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": "32339", "episode": 1},
	}); err != nil {
		t.Errorf("字符串/整数参数解析失败: %v", err)
	}

	if _, err := provider.PlaybackURL(context.Background(), Episode{}); !errors.Is(err, ErrMissingPlaybackParams) {
		t.Errorf("缺参数应返回 ErrMissingPlaybackParams，实际 %v", err)
	}
	if _, err := provider.PlaybackURL(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": 32339, "episode": 0},
	}); !errors.Is(err, ErrMissingPlaybackParams) {
		t.Errorf("episode=0 应返回 ErrMissingPlaybackParams，实际 %v", err)
	}
}

func TestProviderNoPlayableLines(t *testing.T) {
	// 一条合法 protobuf：VodResponse 内只有一个 url 字段，但 url 是非法混淆串
	invalidURL := "!!!!"
	payload := append([]byte{0x0a, byte(len(invalidURL) + 2), 0x0a, byte(len(invalidURL))}, []byte(invalidURL)...)
	client, _ := newStubClient(t, map[string]stubRoute{
		"/vod/32339/99": {http.StatusOK, payload, "application/octet-stream"},
	})
	client.probeCount = 0
	provider := NewProvider(client)
	_, err := provider.PlaybackURL(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": 32339, "episode": 99},
	})
	if !errors.Is(err, ErrNoPlayableURL) {
		t.Fatalf("无可用线路应返回 ErrNoPlayableURL，实际 %v", err)
	}
}

func TestPickReachableFallsBackToFirst(t *testing.T) {
	restore := SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Host == "ok.test" {
			return stubResponse(req, http.StatusPartialContent, []byte("x"), "video/mp4"), nil
		}
		return stubResponse(req, http.StatusNotFound, nil, "text/plain"), nil
	}))
	t.Cleanup(restore)
	client := NewClient()
	client.probeCount = 2
	client.probeTimeout = 200 * time.Millisecond
	provider := &provider{client: client}
	lines := []VodLine{
		{URL: "https://bad.test/a.mp4"},
		{URL: "https://ok.test/b.mp4"},
		{URL: "https://ok.test/c.mp4"},
	}
	if got := provider.pickReachable(context.Background(), lines); got.URL != lines[1].URL {
		t.Fatalf("应选中第二条可达线路，实际 %q", got.URL)
	}

	// 全部探测失败时仍回退排序第一条
	allBad := []VodLine{{URL: "https://bad.test/1.mp4"}, {URL: "https://bad.test/2.mp4"}}
	if got := provider.pickReachable(context.Background(), allBad); got.URL != allBad[0].URL {
		t.Fatalf("全部不可达应回退第一条，实际 %q", got.URL)
	}
}

func TestConfigNormalize(t *testing.T) {
	cfg := Config{BaseURL: " https://a.test/ ", APIS: []string{"https://a.test", "https://b.test/", "not-a-url", ""}}
	cfg.normalize("https://fallback.test")
	if cfg.BaseURL != "https://a.test" {
		t.Errorf("BaseURL = %q", cfg.BaseURL)
	}
	if len(cfg.APIS) != 2 || cfg.APIS[0] != "https://a.test" || cfg.APIS[1] != "https://b.test" {
		t.Errorf("APIS = %v", cfg.APIS)
	}
	empty := Config{}
	empty.normalize("https://fallback.test/")
	if empty.BaseURL != "https://fallback.test" || len(empty.APIS) != 1 || empty.APIS[0] != "https://fallback.test" {
		t.Errorf("fallback 归一化 = %+v", empty)
	}
}
