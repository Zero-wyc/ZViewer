package api_test

import (
	"net/http"
	"net/url"
	"testing"
)

// AniCh P2 新增端点：外部 ID 解析与 BT 资源搜索的参数校验与响应映射

func TestAniChApplinkAndTorrentsRoutes(t *testing.T) {
	env, transport := setupAnich(t)
	transport.mu.Lock()
	transport.routes["anich.test/applink/resolve"] = anichTestResponse{
		status:      http.StatusOK,
		body:        []byte(`{"type":"bangumi","id":32339,"source":"bangumi","matchedId":"400602"}`),
		contentType: "application/json",
	}
	transport.routes["torrent.test/list"] = anichTestResponse{
		status: http.StatusOK,
		body: []byte(`{"HasMore":true,"Resources":[{
			"Title":"[VCB-Studio] 进击的巨人",
			"TypeId":1,"TypeName":"季度全集",
			"SubgroupId":581,"SubgroupName":"VCB-Studio",
			"Magnet":"magnet:?xt=urn:btih:abc",
			"PageUrl":"https://share.dmhy.org/topics/view/1",
			"FileSize":"110.5GB","PublishDate":"2026-01-01 00:00:00"
		}]}`),
		contentType: "application/json",
	}
	transport.mu.Unlock()

	id := env.seedUser(t, "anich-p2", "pass-1234", "user", "active")
	token := env.token(t, id, "user", "anich-p2")

	resp := env.do(t, http.MethodGet, "/api/stream/anich/applink?site=bangumi&id=400602", token, nil)
	if resp.status != http.StatusOK {
		t.Fatalf("applink 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	result, _ := resp.body["result"].(map[string]any)
	if result["type"] != "bangumi" || result["id"].(float64) != 32339 || result["matchedId"] != "400602" {
		t.Errorf("applink 结果 = %v", result)
	}

	resp = env.do(t, http.MethodGet,
		"/api/stream/anich/torrents?keyword="+url.QueryEscape("进击的巨人")+"&subgroup=581&type=1", token, nil)
	if resp.status != http.StatusOK {
		t.Fatalf("torrents 期望 200，实际 %d %s", resp.status, resp.raw)
	}
	hasMore, _ := resp.body["hasMore"].(bool)
	if !hasMore {
		t.Errorf("hasMore = %v，期望 true", resp.body["hasMore"])
	}
	resources, _ := resp.body["resources"].([]any)
	if len(resources) != 1 {
		t.Fatalf("resources = %v", resp.body["resources"])
	}
	resource, _ := resources[0].(map[string]any)
	if resource["title"] != "[VCB-Studio] 进击的巨人" || resource["subgroupName"] != "VCB-Studio" ||
		resource["magnet"] != "magnet:?xt=urn:btih:abc" || resource["fileSize"] != "110.5GB" {
		t.Errorf("资源字段 = %v", resource)
	}

	cases := []struct {
		path    string
		message string
	}{
		{"/api/stream/anich/applink?id=400602", "缺少 site 参数"},
		{"/api/stream/anich/applink?site=bangumi", "缺少 id 参数"},
		{"/api/stream/anich/torrents", "缺少 keyword 参数"},
		{"/api/stream/anich/torrents?keyword=x&subgroup=abc", "subgroup 参数非法"},
		{"/api/stream/anich/torrents?keyword=x&type=abc", "type 参数非法"},
	}
	for _, c := range cases {
		resp := env.do(t, http.MethodGet, c.path, token, nil)
		if resp.status != http.StatusBadRequest {
			t.Errorf("%s 期望 400，实际 %d %s", c.path, resp.status, resp.raw)
			continue
		}
		if resp.body["message"] != c.message {
			t.Errorf("%s 文案 = %v，期望 %s", c.path, resp.body["message"], c.message)
		}
	}
}
