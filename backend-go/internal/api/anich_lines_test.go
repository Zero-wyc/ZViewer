package api_test

import (
	"net/http"
	"strings"
	"testing"
)

// AniCh 线路列表 / 指定线路解析端点验证
func TestAniChLinesAndSelectLine(t *testing.T) {
	env, transport := setupAnich(t)
	transport.mu.Lock()
	transport.routes["anich.test/vod/32339/2"] = anichTestResponse{
		status:      http.StatusOK,
		body:        readAnichFixture(t, "vod.json"),
		contentType: "application/json; charset=utf-8",
	}
	transport.mu.Unlock()

	// 未登录不可访问
	if resp := env.do(t, http.MethodPost, "/api/stream/anich/lines", "", map[string]any{}); resp.status != http.StatusUnauthorized {
		t.Fatalf("未鉴权 lines 期望 401，实际 %d", resp.status)
	}

	id := env.seedUser(t, "anich-lines", "pass-1234", "user", "active")
	token := env.token(t, id, "user", "anich-lines")
	episode := map[string]any{
		"id":            "32339-2",
		"title":         "第二集",
		"episodeNumber": 2,
		"playbackParams": map[string]any{
			"bangumiId": 32339,
			"episode":   2,
		},
	}

	// 线路列表
	resp := env.do(t, http.MethodPost, "/api/stream/anich/lines", token, map[string]any{
		"source":  "anich",
		"episode": episode,
	})
	if resp.status != http.StatusOK {
		t.Fatalf("lines 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	lines, _ := resp.body["lines"].([]any)
	if len(lines) != 45 {
		t.Fatalf("线路数 = %d，期望 45", len(lines))
	}
	first, _ := lines[0].(map[string]any)
	if first["index"].(float64) != 1 || first["id"] == "" || first["label"] != "1080P · jk-11 · MP4" {
		t.Errorf("首条线路 = %v", first)
	}
	secondID, _ := lines[1].(map[string]any)["id"].(string)
	fifthID, _ := lines[4].(map[string]any)["id"].(string)
	if secondID == "" || fifthID == "" || secondID == fifthID {
		t.Fatalf("线路 ID 异常: second=%q fifth=%q", secondID, fifthID)
	}
	if hits := transport.hitCount("anich.test/vod/32339/2"); hits != 1 {
		t.Fatalf("lines 上游请求数 = %d，期望 1", hits)
	}

	// 再次拉列表命中缓存，不重复请求上游
	resp = env.do(t, http.MethodPost, "/api/stream/anich/lines", token, map[string]any{
		"source":  "anich",
		"episode": episode,
	})
	if resp.status != http.StatusOK {
		t.Fatalf("二次 lines 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	if hits := transport.hitCount("anich.test/vod/32339/2"); hits != 1 {
		t.Errorf("线路缓存未命中，上游请求数 = %d", hits)
	}

	// 默认自动解析：返回排序第一条
	autoResp := env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source":  "anich",
		"episode": episode,
	})
	if autoResp.status != http.StatusOK {
		t.Fatalf("自动 resolve 期望 200，实际 %d %s", autoResp.status, autoResp.raw)
	}
	autoURL, _ := autoResp.body["url"].(string)
	if !strings.HasPrefix(autoURL, "https://") {
		t.Fatalf("自动解析地址 = %v", autoURL)
	}

	// 指定第 5 条线路：返回该线路而非自动线路，且线路缓存复用
	lineResp := env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source":  "anich",
		"episode": episode,
		"lineId":  fifthID,
	})
	if lineResp.status != http.StatusOK {
		t.Fatalf("指定线路 resolve 期望 200，实际 %d %s", lineResp.status, lineResp.raw)
	}
	lineURL, _ := lineResp.body["url"].(string)
	if lineURL == autoURL {
		t.Errorf("指定线路仍返回自动线路 %q", lineURL)
	}
	if hits := transport.hitCount("anich.test/vod/32339/2"); hits != 1 {
		t.Errorf("指定线路解析不应重拉上游，请求数 = %d", hits)
	}

	// 同一线路二次解析命中解析缓存
	lineResp2 := env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source":  "anich",
		"episode": episode,
		"lineId":  fifthID,
	})
	if lineResp2.status != http.StatusOK || lineResp2.body["url"] != lineURL {
		t.Fatalf("缓存后指定线路 resolve = %d %v", lineResp2.status, lineResp2.body)
	}

	// 指定另一条线路得到不同地址（与自动缓存、第 5 条缓存互不串用）
	secondResp := env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source":  "anich",
		"episode": episode,
		"lineId":  secondID,
	})
	if secondResp.status != http.StatusOK {
		t.Fatalf("第二条线路 resolve 期望 200，实际 %d %s", secondResp.status, secondResp.raw)
	}
	secondURL, _ := secondResp.body["url"].(string)
	if secondURL == autoURL || secondURL == lineURL {
		t.Errorf("第二条线路地址与其它线路重复: %q", secondURL)
	}

	// 失效的 lineId 回退自动线路
	staleResp := env.do(t, http.MethodPost, "/api/stream/anich/resolve", token, map[string]any{
		"source":  "anich",
		"episode": episode,
		"lineId":  "deadbeef00",
	})
	if staleResp.status != http.StatusOK || staleResp.body["url"] != autoURL {
		t.Errorf("失效线路应回退自动线路: %d %v", staleResp.status, staleResp.body)
	}

	// 参数校验
	validation := []struct {
		name    string
		body    map[string]any
		status  int
		message string
	}{
		{
			name: "缺 source", body: map[string]any{"episode": episode},
			status: 400, message: "缺少 source 参数",
		},
		{
			name: "缺 episode", body: map[string]any{"source": "anich"},
			status: 400, message: "缺少 episode 参数",
		},
		{
			name: "未知数据源", body: map[string]any{"source": "other", "episode": episode},
			status: 400, message: "未知的数据源",
		},
		{
			name: "缺播放参数", body: map[string]any{"source": "anich", "episode": map[string]any{
				"id": "x", "title": "x", "playbackParams": map[string]any{},
			}},
			status: 400, message: "缺少播放参数",
		},
		{
			name: "无可用线路", body: map[string]any{"source": "anich", "episode": map[string]any{
				"id": "32339-404", "title": "无线路", "playbackParams": map[string]any{"bangumiId": 32339, "episode": 404},
			}},
			status: 404, message: "无法解析播放地址",
		},
		{
			name: "上游异常", body: map[string]any{"source": "anich", "episode": map[string]any{
				"id": "32339-500", "title": "上游异常", "playbackParams": map[string]any{"bangumiId": 32339, "episode": 500},
			}},
			status: 502, message: "boom",
		},
	}
	for _, c := range validation {
		t.Run(c.name, func(t *testing.T) {
			resp := env.do(t, http.MethodPost, "/api/stream/anich/lines", token, c.body)
			if resp.status != c.status {
				t.Fatalf("期望 %d，实际 %d %s", c.status, resp.status, resp.raw)
			}
			message, _ := resp.body["message"].(string)
			if c.status == 502 {
				if !strings.Contains(message, c.message) {
					t.Errorf("502 文案 = %q，期望包含 %q", message, c.message)
				}
				return
			}
			if message != c.message {
				t.Errorf("文案 = %q，期望 %q", message, c.message)
			}
		})
	}
}
