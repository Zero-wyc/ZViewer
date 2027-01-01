package anich

import (
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"sort"
	"strings"
	"sync"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"
)

const p2ConfigJSON = `{
  "baseUrl": "https://anich.test",
  "bilibiliApiUrl": "https://dm.bili.test",
  "qqVideoApiUrl": "https://dm.qq.test",
  "dandanApiUrl": "https://dandan.test",
  "torrentSearchApi": "https://torrent.test",
  "apis": ["https://anich.test"]
}`

// newP2Client 构造走可编排 handler 的客户端；/check/api 统一返回 p2ConfigJSON
func newP2Client(t *testing.T, handler func(*http.Request) (int, []byte)) *Client {
	t.Helper()
	restoreBootstrap := defaultBootstrap
	defaultBootstrap = []string{"https://anich.test"}
	t.Cleanup(func() { defaultBootstrap = restoreBootstrap })
	restore := SetTransport(roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path == "/check/api" {
			return stubResponse(req, http.StatusOK, []byte(p2ConfigJSON), "application/json"), nil
		}
		status, body := handler(req)
		contentType := "application/octet-stream"
		trimmed := bytes.TrimSpace(body)
		if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') {
			contentType = "application/json"
		}
		return stubResponse(req, status, body, contentType), nil
	}))
	t.Cleanup(restore)
	return NewClient()
}

func gzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(raw); err != nil {
		t.Fatalf("gzip 写入失败: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("gzip 关闭失败: %v", err)
	}
	return buffer.Bytes()
}

func wireStringField(num protowire.Number, value string) []byte {
	return protowire.AppendString(protowire.AppendTag(nil, num, protowire.BytesType), value)
}

func wireVarintField(num protowire.Number, value uint64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(nil, num, protowire.VarintType), value)
}

func biliElem(id uint64, progressMs, mode, fontSize, color uint64, content, idStr string) []byte {
	parts := make([][]byte, 0, 8)
	if id != 0 {
		parts = append(parts, wireVarintField(1, id))
	}
	parts = append(parts,
		wireVarintField(2, progressMs),
		wireVarintField(3, mode),
		wireVarintField(4, fontSize),
		wireVarintField(5, color),
		wireStringField(7, content),
	)
	if idStr != "" {
		parts = append(parts, wireStringField(12, idStr))
	}
	return bytes.Join(parts, nil)
}

func biliPage(elems ...[]byte) []byte {
	out := make([]byte, 0, 256)
	for _, elem := range elems {
		out = append(out, wireStringField(1, string(elem))...)
	}
	return out
}

func TestP2FetchDetail(t *testing.T) {
	client := newP2Client(t, func(req *http.Request) (int, []byte) {
		if req.URL.Host == "anich.test" && req.URL.Path == "/bangumi/detail/32339" {
			return http.StatusOK, readFixture(t, "detail.json")
		}
		return http.StatusNotFound, []byte("not found")
	})
	detail, err := client.FetchDetail(context.Background(), 32339)
	if err != nil {
		t.Fatalf("取详情失败: %v", err)
	}
	if detail.ID != 32339 || detail.Title != "葬送的芙莉莲" {
		t.Errorf("详情 = %+v", detail)
	}
	if got := detail.SiteID("bangumi"); got != "400602" {
		t.Errorf("bgm 条目 id = %q，期望 400602", got)
	}
	if got := detail.SiteID("missing"); got != "" {
		t.Errorf("不存在的 site 应返回空串，实际 %q", got)
	}
}

func TestP2EpisodesEnrichment(t *testing.T) {
	episodesBody := readFixture(t, "episodes.bin")
	detailBody := readFixture(t, "detail.json")
	handler := func(req *http.Request) (int, []byte) {
		switch req.URL.Path {
		case "/bangumi/episodes/32339":
			return http.StatusOK, episodesBody
		case "/bangumi/detail/32339":
			return http.StatusOK, detailBody
		}
		return http.StatusNotFound, []byte("not found")
	}
	provider := NewProvider(newP2Client(t, handler))
	episodes, err := provider.Episodes(context.Background(), "32339")
	if err != nil || len(episodes) != 28 {
		t.Fatalf("分集失败: len=%d err=%v", len(episodes), err)
	}
	params := episodes[0].PlaybackParams
	if params["bangumiTitle"] != "葬送的芙莉莲" {
		t.Errorf("bangumiTitle = %v", params["bangumiTitle"])
	}
	if params["bgmSubjectId"] != "400602" {
		t.Errorf("bgmSubjectId = %v", params["bgmSubjectId"])
	}

	// 详情失败只丢标题/映射，不阻断分集
	provider = NewProvider(newP2Client(t, func(req *http.Request) (int, []byte) {
		if req.URL.Path == "/bangumi/episodes/32339" {
			return http.StatusOK, episodesBody
		}
		return http.StatusInternalServerError, []byte(`{"error":true,"message":"detail down"}`)
	}))
	episodes, err = provider.Episodes(context.Background(), "32339")
	if err != nil || len(episodes) != 28 {
		t.Fatalf("详情失败不应阻断分集: len=%d err=%v", len(episodes), err)
	}
	if _, exists := episodes[0].PlaybackParams["bangumiTitle"]; exists {
		t.Errorf("详情失败时不应有 bangumiTitle: %v", episodes[0].PlaybackParams)
	}
}

func TestP2PlaybackFallbackByName(t *testing.T) {
	vodJSON := readFixture(t, "vod.json")
	expectedRaw, _ := decodeProtoBody(vodJSON)
	vodItems, err := DecodeVodResponse(expectedRaw)
	if err != nil {
		t.Fatalf("解码夹具失败: %v", err)
	}
	expectedURL := RankVodLines(BuildVodLines(vodItems))[0].URL

	t.Run("主链失败走名称回退", func(t *testing.T) {
		var mu sync.Mutex
		var requests []string
		client := newP2Client(t, func(req *http.Request) (int, []byte) {
			mu.Lock()
			requests = append(requests, req.URL.Path+"?"+req.URL.RawQuery)
			mu.Unlock()
			switch req.URL.Path {
			case "/vod/32339/1":
				return http.StatusInternalServerError, []byte(`{"error":true,"message":"primary down"}`)
			case "/vod/search":
				if req.URL.Query().Get("keyword") != "葬送的芙莉莲" {
					return http.StatusBadRequest, []byte(`{"error":true,"message":"bad keyword"}`)
				}
				return http.StatusOK, []byte(`["Frieren","葬送的芙莉莲"]`)
			case "/vod/episode":
				if req.URL.Query().Get("title") != "葬送的芙莉莲" {
					return http.StatusBadRequest, []byte(`{"error":true,"message":"bad title"}`)
				}
				return http.StatusOK, []byte(`["PV","第1集","第2集"]`)
			case "/vod/get":
				if req.URL.Query().Get("title") != "葬送的芙莉莲" || req.URL.Query().Get("episode") != "第1集" {
					return http.StatusBadRequest, []byte(`{"error":true,"message":"bad args"}`)
				}
				return http.StatusOK, vodJSON
			}
			return http.StatusNotFound, []byte("not found")
		})
		client.probeCount = 0
		provider := NewProvider(client)
		resolved, err := provider.PlaybackURL(context.Background(), Episode{
			ID:    "32339-1",
			Title: "冒险的终点",
			PlaybackParams: map[string]any{
				"bangumiId":    uint32(32339),
				"episode":      uint32(1),
				"bangumiTitle": "葬送的芙莉莲",
			},
		})
		if err != nil {
			t.Fatalf("回退解析失败: %v", err)
		}
		if resolved.URL != expectedURL {
			t.Errorf("回退线路 = %q，期望 %q", resolved.URL, expectedURL)
		}
		joined := strings.Join(requests, "\n")
		for _, want := range []string{"/vod/search?", "/vod/episode?", "/vod/get?"} {
			if !strings.Contains(joined, want) {
				t.Errorf("未请求 %s: %s", want, joined)
			}
		}
	})

	t.Run("片名搜索失败不阻断回退", func(t *testing.T) {
		client := newP2Client(t, func(req *http.Request) (int, []byte) {
			switch req.URL.Path {
			case "/vod/32339/1":
				return http.StatusOK, nil // 200 但没有线路
			case "/vod/search":
				return http.StatusInternalServerError, []byte(`{"error":true,"message":"unauthorized"}`)
			case "/vod/episode":
				return http.StatusOK, []byte(`["第1话"]`)
			case "/vod/get":
				if req.URL.Query().Get("title") != "葬送的芙莉莲" || req.URL.Query().Get("episode") != "第1话" {
					return http.StatusBadRequest, []byte(`{"error":true,"message":"bad args"}`)
				}
				return http.StatusOK, vodJSON
			}
			return http.StatusNotFound, []byte("not found")
		})
		client.probeCount = 0
		provider := NewProvider(client)
		resolved, err := provider.PlaybackURL(context.Background(), Episode{
			PlaybackParams: map[string]any{
				"bangumiId":    uint32(32339),
				"episode":      uint32(1),
				"bangumiTitle": "葬送的芙莉莲",
			},
		})
		if err != nil || resolved.URL != expectedURL {
			t.Fatalf("回退失败: resolved=%v err=%v", resolved, err)
		}
	})

	t.Run("回退也失败时保留主链错误", func(t *testing.T) {
		client := newP2Client(t, func(req *http.Request) (int, []byte) {
			switch req.URL.Path {
			case "/vod/32339/1":
				return http.StatusInternalServerError, []byte(`{"error":true,"message":"primary down"}`)
			case "/vod/search":
				return http.StatusOK, []byte(`["葬送的芙莉莲"]`)
			case "/vod/episode":
				return http.StatusOK, []byte(`["PV"]`)
			}
			return http.StatusNotFound, []byte("not found")
		})
		client.probeCount = 0
		provider := NewProvider(client)
		_, err := provider.PlaybackURL(context.Background(), Episode{
			PlaybackParams: map[string]any{
				"bangumiId":    uint32(32339),
				"episode":      uint32(1),
				"bangumiTitle": "葬送的芙莉莲",
			},
		})
		if err == nil || !strings.Contains(err.Error(), "primary down") {
			t.Errorf("错误 = %v，期望保留主链错误", err)
		}
	})

	t.Run("主链成功不走回退", func(t *testing.T) {
		var mu sync.Mutex
		fallbackCalled := false
		client := newP2Client(t, func(req *http.Request) (int, []byte) {
			if req.URL.Path == "/vod/32339/1" {
				return http.StatusOK, vodJSON
			}
			if strings.HasPrefix(req.URL.Path, "/vod/") {
				mu.Lock()
				fallbackCalled = true
				mu.Unlock()
			}
			// 其余请求是线路可达性探测，返回 404 让探测失败回退排序第一条
			return http.StatusNotFound, []byte("not found")
		})
		client.probeCount = 0
		provider := NewProvider(client)
		if _, err := provider.PlaybackURL(context.Background(), Episode{
			PlaybackParams: map[string]any{
				"bangumiId":    uint32(32339),
				"episode":      uint32(1),
				"bangumiTitle": "葬送的芙莉莲",
			},
		}); err != nil {
			t.Fatalf("主链解析失败: %v", err)
		}
		mu.Lock()
		defer mu.Unlock()
		if fallbackCalled {
			t.Error("主链成功时不应调用回退接口")
		}
	})
}

func TestP2PickVodHelpers(t *testing.T) {
	if got := pickVodTitle([]string{"Frieren", "葬送的芙莉莲"}, "葬送的芙莉莲"); got != "葬送的芙莉莲" {
		t.Errorf("pickVodTitle 完全匹配 = %q", got)
	}
	if got := pickVodTitle([]string{" ", "Frieren"}, "未命中"); got != "Frieren" {
		t.Errorf("pickVodTitle 取首条非空 = %q", got)
	}
	if got := pickVodTitle(nil, "x"); got != "" {
		t.Errorf("pickVodTitle 空候选 = %q", got)
	}

	labels := []string{"PV", "第1集", "第02话", "第3集", "冒险的终点"}
	cases := []struct {
		number uint32
		title  string
		want   string
	}{
		{number: 1, title: "", want: "第1集"},
		{number: 2, title: "", want: "第02话"},
		{number: 3, title: "", want: "第3集"},
		{number: 1, title: "冒险的终点", want: "冒险的终点"},
		{number: 9, title: "", want: ""},
	}
	for _, c := range cases {
		if got := pickVodEpisodeLabel(labels, c.number, c.title); got != c.want {
			t.Errorf("pickVodEpisodeLabel(%d, %q) = %q，期望 %q", c.number, c.title, got, c.want)
		}
	}
}

func TestP2FetchBiliDanmaku(t *testing.T) {
	page1 := biliPage(
		biliElem(111, 1500, 1, 25, 0xffffff, "第一条", "7656111"),
		biliElem(222, 30000, 5, 18, 0xff0000, "顶部弹幕", ""),
	)
	page2 := biliPage(
		biliElem(333, 7890, 4, 0, 0x00ff00, "第二条", ""),
	)
	client := newP2Client(t, func(req *http.Request) (int, []byte) {
		if req.URL.Host != "dm.bili.test" || req.URL.Path != "/" {
			return http.StatusNotFound, []byte("not found")
		}
		if req.URL.Query().Get("type") != "1" || req.URL.Query().Get("oid") != "1339446971" {
			return http.StatusBadRequest, []byte("bad params")
		}
		switch req.URL.Query().Get("segment_index") {
		case "1":
			return http.StatusOK, gzipBytes(t, page1)
		case "2":
			return http.StatusOK, gzipBytes(t, page2)
		default:
			return http.StatusNotModified, nil
		}
	})
	items, err := client.FetchBiliDanmaku(context.Background(), "1339446971")
	if err != nil {
		t.Fatalf("拉取 B站弹幕失败: %v", err)
	}
	if len(items) != 3 {
		t.Fatalf("弹幕数 = %d，期望 3", len(items))
	}
	first := items[0]
	if first.ID != "7656111" || first.Content != "第一条" || first.ProgressMs != 1500 ||
		first.Mode != 1 || first.FontSize != 25 || first.Color != 0xffffff {
		t.Errorf("首条 = %+v", first)
	}
	second := items[1]
	if second.ID != "222" || second.Mode != 5 || second.FontSize != 18 || second.Color != 0xff0000 {
		t.Errorf("次条 = %+v", second)
	}
	third := items[2]
	if third.ID != "333" || third.Mode != 4 || third.Content != "第二条" {
		t.Errorf("第三条 = %+v", third)
	}
}

func TestP2FetchQQDanmaku(t *testing.T) {
	t.Run("按时长分段", func(t *testing.T) {
		var mu sync.Mutex
		var windows []string
		client := newP2Client(t, func(req *http.Request) (int, []byte) {
			if req.URL.Host != "dm.qq.test" || !strings.HasPrefix(req.URL.Path, "/barrage/segment/abc/t/v1/") {
				return http.StatusNotFound, []byte("not found")
			}
			rangePart := strings.TrimPrefix(req.URL.Path, "/barrage/segment/abc/t/v1/")
			mu.Lock()
			windows = append(windows, rangePart)
			mu.Unlock()
			if rangePart == "0/120000" {
				return http.StatusOK, []byte(`{"barrage_list":[
					{"id":"1001","time_offset":"1500","content":"腾讯一","rick_type":0},
					{"id":1002,"time_offset":"30000","content":"腾讯顶部","rick_type":2},
					{"id":"1003","time_offset":"31000","content":"  ","rick_type":0}
				]}`)
			}
			return http.StatusOK, []byte(`{"barrage_list":[]}`)
		})
		items, err := client.FetchQQDanmaku(context.Background(), "mzc00200/l4100oh6xb3/abc", 240)
		if err != nil {
			t.Fatalf("拉取腾讯弹幕失败: %v", err)
		}
		if len(items) != 2 {
			t.Fatalf("弹幕数 = %d，期望 2", len(items))
		}
		if items[0].ID != "1001" || items[0].OffsetMs != 1500 || items[0].Content != "腾讯一" || items[0].RickType != 0 {
			t.Errorf("首条 = %+v", items[0])
		}
		if items[1].ID != "1002" || items[1].OffsetMs != 30000 || items[1].RickType != 2 {
			t.Errorf("次条 = %+v", items[1])
		}
		mu.Lock()
		defer mu.Unlock()
		sort.Strings(windows)
		if len(windows) != 2 || windows[0] != "0/120000" || windows[1] != "120000/240000" {
			t.Errorf("分段窗口 = %v，期望 0/120000 与 120000/240000", windows)
		}
	})

	t.Run("时长未知逐段探测", func(t *testing.T) {
		var mu sync.Mutex
		var windows []string
		client := newP2Client(t, func(req *http.Request) (int, []byte) {
			rangePart := strings.TrimPrefix(req.URL.Path, "/barrage/segment/abc/t/v1/")
			mu.Lock()
			windows = append(windows, rangePart)
			mu.Unlock()
			if rangePart == "0/120000" {
				return http.StatusOK, []byte(`{"barrage_list":[{"id":"1","time_offset":"0","content":"x","rick_type":0}]}`)
			}
			return http.StatusOK, []byte(`{"barrage_list":[]}`)
		})
		items, err := client.FetchQQDanmaku(context.Background(), "abc", 0)
		if err != nil || len(items) != 1 {
			t.Fatalf("items=%d err=%v", len(items), err)
		}
		mu.Lock()
		defer mu.Unlock()
		if len(windows) != 2 {
			t.Errorf("探测次数 = %d，期望 2（第一段有数据、第二段为空即停）", len(windows))
		}
	})
}

func TestP2FetchDandanComments(t *testing.T) {
	client := newP2Client(t, func(req *http.Request) (int, []byte) {
		if req.URL.Host != "dandan.test" {
			return http.StatusNotFound, []byte("not found")
		}
		switch req.URL.Path {
		case "/api/v2/bangumi/bgmtv/400602":
			return http.StatusOK, []byte(`{"success":true,"bangumi":{"episodes":[
				{"episodeId":176170001,"episodeNumber":"1","episodeTitle":"第1话"},
				{"episodeId":176170002,"episodeNumber":"2","episodeTitle":"第2话"},
				{"episodeId":176179105,"episodeNumber":"C5","episodeTitle":"Ending"}
			]}}`)
		case "/api/v2/comment/176170002":
			if req.URL.Query().Get("withRelated") != "false" || req.URL.Query().Get("chConvert") != "0" {
				return http.StatusBadRequest, []byte(`{"error":true,"message":"bad query"}`)
			}
			return http.StatusOK, []byte(`{"comments":[
				{"cid":9001,"p":"323.90,5,16777215,abc","m":"顶部弹幕"},
				{"cid":9002,"p":"10,4,255,def","m":"底部弹幕"},
				{"cid":"9003","p":"1,1,16777215,ghi","m":"   "}
			]}`)
		}
		return http.StatusNotFound, []byte("not found")
	})
	items, err := client.FetchDandanComments(context.Background(), "400602", 2, "冒险的终点")
	if err != nil {
		t.Fatalf("拉取弹弹play 弹幕失败: %v", err)
	}
	if len(items) != 2 {
		t.Fatalf("评论数 = %d，期望 2（空白过滤）", len(items))
	}
	if items[0].ID != "9001" || items[0].P != "323.90,5,16777215,abc" || items[0].Content != "顶部弹幕" {
		t.Errorf("首条 = %+v", items[0])
	}
	if items[1].ID != "9002" || items[1].Content != "底部弹幕" {
		t.Errorf("次条 = %+v", items[1])
	}

	if _, err := client.FetchDandanComments(context.Background(), "400602", 9, ""); err == nil || !strings.Contains(err.Error(), "未找到第 9 集") {
		t.Errorf("缺集错误 = %v", err)
	}
}

func TestP2SearchTorrents(t *testing.T) {
	client := newP2Client(t, func(req *http.Request) (int, []byte) {
		if req.URL.Host != "torrent.test" || req.URL.Path != "/list" {
			return http.StatusNotFound, []byte("not found")
		}
		query := req.URL.Query()
		if query.Get("keyword") != "进击的巨人" || query.Get("r") == "" {
			return http.StatusBadRequest, []byte(`{"error":true,"message":"bad keyword"}`)
		}
		if query.Get("subgroup") != "581" || query.Get("type") != "1" {
			return http.StatusBadRequest, []byte(`{"error":true,"message":"bad filters"}`)
		}
		return http.StatusOK, []byte(`{"HasMore":true,"Resources":[{
			"Title":"[VCB-Studio] 进击的巨人 10-bit 1080p HEVC BDRip",
			"TypeId":1,"TypeName":"季度全集",
			"SubgroupId":581,"SubgroupName":"VCB-Studio",
			"Magnet":"magnet:?xt=urn:btih:0123456789abcdef",
			"PageUrl":"https://share.dmhy.org/topics/view/1.html",
			"FileSize":"110.5GB","PublishDate":"2026-01-01 00:00:00"
		}]}`)
	})
	result, err := client.SearchTorrents(context.Background(), "进击的巨人", 581, 1)
	if err != nil {
		t.Fatalf("BT 搜索失败: %v", err)
	}
	if !result.HasMore || len(result.Resources) != 1 {
		t.Fatalf("结果 = %+v", result)
	}
	resource := result.Resources[0]
	if resource.Title != "[VCB-Studio] 进击的巨人 10-bit 1080p HEVC BDRip" ||
		resource.TypeName != "季度全集" || resource.SubgroupID != 581 || resource.SubgroupName != "VCB-Studio" ||
		resource.Magnet != "magnet:?xt=urn:btih:0123456789abcdef" ||
		resource.PageURL != "https://share.dmhy.org/topics/view/1.html" ||
		resource.FileSize != "110.5GB" || resource.PublishDate != "2026-01-01 00:00:00" {
		t.Errorf("资源字段 = %+v", resource)
	}

	// 负值过滤条件不出现在请求里
	client = newP2Client(t, func(req *http.Request) (int, []byte) {
		query := req.URL.Query()
		if _, ok := query["subgroup"]; ok {
			return http.StatusBadRequest, []byte(`{"error":true,"message":"subgroup should be omitted"}`)
		}
		if _, ok := query["type"]; ok {
			return http.StatusBadRequest, []byte(`{"error":true,"message":"type should be omitted"}`)
		}
		return http.StatusOK, []byte(`{"HasMore":false,"Resources":[]}`)
	})
	if _, err := client.SearchTorrents(context.Background(), "fate", -1, -1); err != nil {
		t.Fatalf("负值过滤失败: %v", err)
	}
}

func TestP2ResolveApplink(t *testing.T) {
	client := newP2Client(t, func(req *http.Request) (int, []byte) {
		if req.URL.Host != "anich.test" || req.URL.Path != "/applink/resolve" {
			return http.StatusNotFound, []byte("not found")
		}
		switch req.URL.Query().Get("site") {
		case "bangumi":
			if req.URL.Query().Get("id") != "400602" {
				return http.StatusBadRequest, []byte(`{"error":true,"message":"bad id"}`)
			}
			return http.StatusOK, []byte(`{"type":"bangumi","id":32339,"source":"bangumi","matchedId":"400602"}`)
		case "tmdb":
			return http.StatusOK, []byte(`{"type":"search","keyword":"葬送のフリーレン","source":"series","seriesId":23481,"matchedId":"tv_209867"}`)
		}
		return http.StatusOK, []byte(`{"type":"none"}`)
	})

	hit, err := client.ResolveApplink(context.Background(), "bangumi", "400602")
	if err != nil {
		t.Fatalf("applink 解析失败: %v", err)
	}
	if hit.Type != "bangumi" || hit.ID != 32339 || hit.Source != "bangumi" || hit.MatchedID != "400602" {
		t.Errorf("直连结果 = %+v", hit)
	}

	suggestion, err := client.ResolveApplink(context.Background(), "tmdb", "209867")
	if err != nil {
		t.Fatalf("applink 建议失败: %v", err)
	}
	if suggestion.Type != "search" || suggestion.Keyword != "葬送のフリーレン" ||
		suggestion.SeriesID != 23481 || suggestion.MatchedID != "tv_209867" {
		t.Errorf("搜索建议 = %+v", suggestion)
	}

	none, err := client.ResolveApplink(context.Background(), "tvdb", "424536")
	if err != nil || none.Type != "none" {
		t.Errorf("未命中结果 = %+v err=%v", none, err)
	}

	if _, err := client.ResolveApplink(context.Background(), "", "x"); err == nil || err.Error() != "缺少 site" {
		t.Errorf("缺 site 错误 = %v", err)
	}
	if _, err := client.ResolveApplink(context.Background(), "bangumi", " "); err == nil || err.Error() != "缺少 id" {
		t.Errorf("缺 id 错误 = %v", err)
	}
}

func TestP2CheckJSONError(t *testing.T) {
	if err := checkJSONError([]byte(`{"error":true,"message":"unauthorized"}`)); err == nil || err.Error() != "unauthorized" {
		t.Errorf("错误体解析 = %v", err)
	}
	if err := checkJSONError([]byte(`{"error":true}`)); err == nil {
		t.Error("无 message 的错误体应返回兜底错误")
	}
	if err := checkJSONError([]byte(`{"type":"none"}`)); err != nil {
		t.Errorf("正常 JSON 不应报错: %v", err)
	}
	if err := checkJSONError([]byte(`["a"]`)); err != nil {
		t.Errorf("数组不应报错: %v", err)
	}
}
