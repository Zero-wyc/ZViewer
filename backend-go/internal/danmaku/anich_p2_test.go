package danmaku

import (
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"strings"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"

	"zviewer/backend/internal/anich"
)

// AniCh 第三方弹幕兜底测试：服务端为空时按 sites 聚合 B站/腾讯/弹弹play

func dmGzip(t *testing.T, raw []byte) []byte {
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

func dmWireStringField(num protowire.Number, value string) []byte {
	return protowire.AppendString(protowire.AppendTag(nil, num, protowire.BytesType), value)
}

func dmWireVarintField(num protowire.Number, value uint64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(nil, num, protowire.VarintType), value)
}

func dmBiliElem(id uint64, progressMs, mode, fontSize, color uint64, content, idStr string) []byte {
	parts := make([][]byte, 0, 8)
	if id != 0 {
		parts = append(parts, dmWireVarintField(1, id))
	}
	parts = append(parts,
		dmWireVarintField(2, progressMs),
		dmWireVarintField(3, mode),
		dmWireVarintField(4, fontSize),
		dmWireVarintField(5, color),
		dmWireStringField(7, content),
	)
	if idStr != "" {
		parts = append(parts, dmWireStringField(12, idStr))
	}
	return bytes.Join(parts, nil)
}

func dmBiliPage(elems ...[]byte) []byte {
	out := make([]byte, 0, 128)
	for _, elem := range elems {
		out = append(out, dmWireStringField(1, string(elem))...)
	}
	return out
}

// jsonSites 构造经前端 JSON 往返后的 sites（[]any 形态）
func jsonSites() []any {
	return []any{
		map[string]any{"site": "tmdb", "id": "tv_3946240"},
		map[string]any{"site": "bili_cid", "id": "1339446971"},
		map[string]any{"site": "qq", "id": "mzc00200wo6sr9q/l4100oh6xb3"},
	}
}

func thirdPartyStaticReplies(t *testing.T) map[string]anichStubReply {
	t.Helper()
	biliSeg1 := dmGzip(t, dmBiliPage(
		dmBiliElem(1, 1000, 1, 25, 0xffffff, "共同弹幕", "b1"),
		dmBiliElem(2, 5000, 4, 18, 0xff0000, "底部弹幕", "b2"),
	))
	biliSeg2 := dmGzip(t, dmBiliPage(
		dmBiliElem(3, 2000, 5, 0, 0x00ff00, "顶部弹幕", "b3"),
	))
	return map[string]anichStubReply{
		"dm.bili.test/?type=1&oid=1339446971&segment_index=1": {http.StatusOK, biliSeg1},
		"dm.bili.test/?type=1&oid=1339446971&segment_index=2": {http.StatusOK, biliSeg2},

		"dm.qq.test/barrage/segment/l4100oh6xb3/t/v1/0/120000": {http.StatusOK, []byte(`{"barrage_list":[
			{"id":"q1","time_offset":"1000","content":"共同弹幕","rick_type":0},
			{"id":"q2","time_offset":"6000","content":"腾讯弹幕","rick_type":2}
		]}`)},
		"dm.qq.test/barrage/segment/l4100oh6xb3/t/v1/120000/240000": {http.StatusOK, []byte(`{"barrage_list":[]}`)},

		"dandan.test/api/v2/bangumi/bgmtv/400602": {http.StatusOK, []byte(`{"success":true,"bangumi":{"episodes":[
			{"episodeId":176170001,"episodeNumber":"1","episodeTitle":"冒险的终点"}
		]}}`)},
		"dandan.test/api/v2/comment/176170001?withRelated=false&chConvert=0": {http.StatusOK, []byte(`{"comments":[
			{"cid":9001,"p":"2,5,16777215,u1","m":"弹弹顶部"},
			{"cid":9002,"p":"7,4,255,u2","m":"弹弹底部"},
			{"cid":9003,"p":"8,1,16777215,u3","m":"弹弹滚动"},
			{"cid":9004,"p":"9,1,255,u4","m":"弹弹底部二"}
		]}`)},
	}
}

func aggregationEpisode() Episode {
	return Episode{
		ID:    "32339-1",
		Title: "冒险的终点",
		PlaybackParams: map[string]any{
			"bangumiId":    float64(32339),
			"episode":      float64(1),
			"duration":     float64(240),
			"sites":        jsonSites(),
			"bgmSubjectId": "400602",
		},
	}
}

func TestAniChDanmakuAggregatesThirdParty(t *testing.T) {
	stub := &anichStub{
		danmakuPages: map[string][]byte{"0": {}}, // 服务端弹幕为空
		static:       thirdPartyStaticReplies(t),
	}
	provider := setupAnichProvider(t, stub)

	items, err := provider.Danmaku(context.Background(), aggregationEpisode(), Context{})
	if err != nil {
		t.Fatalf("聚合取弹幕失败: %v", err)
	}
	if len(items) != 8 {
		t.Fatalf("聚合弹幕数 = %d，期望 8: %+v", len(items), items)
	}
	// 按时间升序
	for i := 1; i < len(items); i++ {
		if items[i].Time < items[i-1].Time {
			t.Fatalf("结果未按时间排序: index=%d %v < %v", i, items[i].Time, items[i-1].Time)
		}
	}

	byContent := make(map[string]Item, len(items))
	dupCount := 0
	for _, item := range items {
		if item.Content == "共同弹幕" {
			dupCount++
		}
		byContent[item.Content] = item
	}
	if dupCount != 1 {
		t.Errorf("同内容同秒弹幕应去重（B站优先），实际出现 %d 次", dupCount)
	}

	cases := []struct {
		content string
		time    float64
		mode    int
		color   int
		size    int
	}{
		{content: "共同弹幕", time: 1, mode: modeScroll, color: 0xffffff, size: 25},
		{content: "顶部弹幕", time: 2, mode: modeTop, color: 0x00ff00, size: 25},
		{content: "弹弹顶部", time: 2, mode: modeTop, color: 0xffffff, size: 25},
		{content: "底部弹幕", time: 5, mode: modeBottom, color: 0xff0000, size: 18},
		{content: "腾讯弹幕", time: 6, mode: modeTop, color: 0xffffff, size: 25},
		{content: "弹弹底部", time: 7, mode: modeBottom, color: 255, size: 25},
		{content: "弹弹滚动", time: 8, mode: modeScroll, color: 0xffffff, size: 25},
		{content: "弹弹底部二", time: 9, mode: modeScroll, color: 255, size: 25},
	}
	for _, c := range cases {
		item, ok := byContent[c.content]
		if !ok {
			t.Errorf("缺少弹幕 %q", c.content)
			continue
		}
		if item.Time != c.time || item.Mode != c.mode || item.Color != c.color || item.Size != c.size || item.ID == "" {
			t.Errorf("弹幕 %q = %+v，期望 time=%v mode=%d color=%#06x size=%d", c.content, item, c.time, c.mode, c.color, c.size)
		}
	}

	// 三个源都确实被请求：B站 2 个分片 + 2 个窗口（240s/120s）+ 弹弹 2 次请求
	if hits := stub.countRequests("/?type=1&oid=1339446971&segment_index=1"); hits != 1 {
		t.Errorf("B站分片 1 请求数 = %d", hits)
	}
	if hits := stub.countRequests("/?type=1&oid=1339446971&segment_index=2"); hits != 1 {
		t.Errorf("B站分片 2 请求数 = %d", hits)
	}
	if hits := stub.countRequests("/barrage/segment/l4100oh6xb3/t/v1/0/120000"); hits != 1 {
		t.Errorf("腾讯第一段请求数 = %d", hits)
	}
	if hits := stub.countRequests("/barrage/segment/l4100oh6xb3/t/v1/120000/240000"); hits != 1 {
		t.Errorf("腾讯第二段请求数 = %d", hits)
	}
	if hits := stub.countRequests("/api/v2/bangumi/bgmtv/400602"); hits != 1 {
		t.Errorf("弹弹play 番剧请求数 = %d", hits)
	}
	if hits := stub.countRequests("/api/v2/comment/176170001"); hits != 1 {
		t.Errorf("弹弹play 弹幕请求数 = %d", hits)
	}
	// 缓存：同集再次调用不再打任何外部源
	if _, err := provider.Danmaku(context.Background(), aggregationEpisode(), Context{}); err != nil {
		t.Fatalf("缓存读取失败: %v", err)
	}
	if hits := stub.countRequests("/barrage/"); hits != 2 {
		t.Errorf("缓存命中后腾讯请求数变化: %d", hits)
	}
}

func TestAniChDanmakuSkipsAggregationWhenServerHasItems(t *testing.T) {
	stub := &anichStub{
		danmakuPages: map[string][]byte{"0": readAnichDanmakuFixture(t, "anich-danmaku.bin")},
	}
	provider := setupAnichProvider(t, stub)
	episode := aggregationEpisode()
	// 有服务端弹幕时，即使带 sites 也不应触发第三方请求
	items, err := provider.Danmaku(context.Background(), episode, Context{})
	if err != nil {
		t.Fatalf("取弹幕失败: %v", err)
	}
	if len(items) != 12 {
		t.Fatalf("服务端弹幕数 = %d，期望 12", len(items))
	}
	for _, prefix := range []string{"/?type=1", "/barrage/", "/api/v2/"} {
		if hits := stub.countRequests(prefix); hits != 0 {
			t.Errorf("服务端有弹幕时不应请求第三方 %s，实际 %d 次", prefix, hits)
		}
	}
}

func TestAniChDanmakuAggregationAllSourcesFail(t *testing.T) {
	stub := &anichStub{
		danmakuPages: map[string][]byte{"0": {}},
		static: map[string]anichStubReply{
			"dm.bili.test/?type=1&oid=999&segment_index=1": {
				http.StatusInternalServerError,
				[]byte(`{"error":true,"message":"bili down"}`),
			},
		},
	}
	provider := setupAnichProvider(t, stub)
	_, err := provider.Danmaku(context.Background(), Episode{
		PlaybackParams: map[string]any{
			"bangumiId": uint32(32339),
			"episode":   uint32(1),
			"sites":     []anich.Site{{Site: "bili_cid", ID: "999"}},
		},
	}, Context{})
	if err == nil || !strings.Contains(err.Error(), "第三方弹幕拉取失败") {
		t.Errorf("全部第三方源失败应报错，实际 %v", err)
	}
}

func TestAniChDanmakuEmptyWithoutSites(t *testing.T) {
	stub := &anichStub{
		danmakuPages: map[string][]byte{"0": {}},
	}
	provider := setupAnichProvider(t, stub)
	items, err := provider.Danmaku(context.Background(), Episode{
		PlaybackParams: map[string]any{"bangumiId": uint32(32339), "episode": uint32(1)},
	}, Context{})
	if err != nil {
		t.Fatalf("无第三方源时不应报错: %v", err)
	}
	if len(items) != 0 {
		t.Errorf("弹幕数 = %d，期望 0", len(items))
	}
}

func TestSiteIDsFromParams(t *testing.T) {
	direct := map[string]any{
		"sites": []anich.Site{{Site: "bili_cid", ID: "1"}, {Site: "qq", ID: "a/b"}, {Site: "bili_cid", ID: "2"}},
	}
	if got := siteIDsFromParams(direct); got["bili_cid"] != "1" || got["qq"] != "a/b" {
		t.Errorf("[]anich.Site 解析 = %v", got)
	}
	roundTrip := map[string]any{"sites": jsonSites()}
	if got := siteIDsFromParams(roundTrip); got["bili_cid"] != "1339446971" || got["qq"] != "mzc00200wo6sr9q/l4100oh6xb3" {
		t.Errorf("[]any 解析 = %v", got)
	}
	if got := siteIDsFromParams(map[string]any{"sites": "oops"}); len(got) != 0 {
		t.Errorf("非法 sites 应返回空表: %v", got)
	}
	if got := siteIDsFromParams(nil); len(got) != 0 {
		t.Errorf("nil 参数应返回空表: %v", got)
	}
}

func TestParseAnichDandanP(t *testing.T) {
	cases := []struct {
		raw   string
		time  float64
		mode  int
		size  int
		color int
	}{
		{raw: "323.90,5,16777215,u1", time: 323.9, mode: modeTop, size: 25, color: 0xffffff},
		{raw: "10,4,255,u2", time: 10, mode: modeBottom, size: 25, color: 255},
		{raw: "1,1,16777215,u3", time: 1, mode: modeScroll, size: 25, color: 0xffffff},
		{raw: "1.5,0,25,16777215,[0,0]", time: 1.5, mode: modeScroll, size: 25, color: 16777215},
		{raw: "2,1,18,255", time: 2, mode: modeScroll, size: 18, color: 255},
		{raw: "", time: 0, mode: modeScroll, size: 25, color: 0xffffff},
		{raw: "bad", time: 0, mode: modeScroll, size: 25, color: 0xffffff},
	}
	for _, c := range cases {
		timeSeconds, mode, size, color := parseAnichDandanP(c.raw)
		if timeSeconds != c.time || mode != c.mode || size != c.size || color != c.color {
			t.Errorf("parseAnichDandanP(%q) = %v/%d/%d/%#06x，期望 %v/%d/%d/%#06x",
				c.raw, timeSeconds, mode, size, color, c.time, c.mode, c.size, c.color)
		}
	}
}

func TestMapBiliMode(t *testing.T) {
	cases := map[uint32]int{1: modeScroll, 4: modeBottom, 5: modeTop, 6: modeScroll, 7: modeScroll}
	for raw, want := range cases {
		if got := mapBiliMode(raw); got != want {
			t.Errorf("mapBiliMode(%d) = %d，期望 %d", raw, got, want)
		}
	}
}

func TestMapAnichDandanMode(t *testing.T) {
	cases := map[int]int{0: modeScroll, 1: modeScroll, 4: modeBottom, 5: modeTop, 9: modeScroll}
	for raw, want := range cases {
		if got := mapAnichDandanMode(raw); got != want {
			t.Errorf("mapAnichDandanMode(%d) = %d，期望 %d", raw, got, want)
		}
	}
}
