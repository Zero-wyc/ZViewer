package ncm

import (
	"context"
	"errors"
	"net/http"
	"os"
	"testing"
)

// TestLiveUpstream 是可选的真实上游对拍，默认跳过
//
// 跑法：
//
//	NCM_LIVE=1 go test ./internal/ncm -run TestLiveUpstream -v
//
// 单测只能验加密形状，通道是否真通必须打一次线上接口；
// 匿名返回 code=200 说明加密与参数都合法，风控只会让 code=460
func TestLiveUpstream(t *testing.T) {
	if os.Getenv("NCM_LIVE") == "" {
		t.Skip("未设置 NCM_LIVE=1，跳过真实上游对拍")
	}
	client := newAPI()

	cases := []struct {
		path string
		want int
	}{
		{"/banner?type=0", 200},
		{"/cloudsearch?keywords=%E5%91%A8%E6%9D%B0%E4%BC%A6&limit=3", 200},
		{"/toplist", 200},
		{"/song/detail?ids=347230", 200},
		{"/lyric?id=347230", 200},
		{"/song/url/v1?id=347230&level=exhigh", 200},
		{"/search?keywords=test&limit=3", 200},
		{"/search/suggest?keywords=test", 200},
		{"/playlist/detail?id=24381616", 200},
		// 匿名时回 200 且 account/profile 为 null，而不是 301
		// （301 是 likelist/user/cloud 这类强登录接口的表现）
		{"/user/account", 200},
		{"/likelist?uid=1", 301},
		{"/user/cloud", 301},
		// 会员信息走 front 段，匿名返回 301「用户未登录」；404 说明上游路径写错
		{"/vip/info", 301},
	}
	for _, item := range cases {
		path, p := parseQueryPath(item.path)
		result, err := client.call(context.Background(), path, p, "")
		if err != nil {
			t.Errorf("%s 调用失败: %v", item.path, err)
			continue
		}
		body, _ := result.Body.(map[string]any)
		code, _ := body["code"].(float64)
		if int(code) != item.want {
			t.Errorf("%s 返回 code=%v，期望 %d；body=%.200v", item.path, body["code"], item.want, body)
			continue
		}
		t.Logf("%-45s code=%v", item.path, body["code"])
	}
}

// TestLiveCheckMusic 验证 /check/music 的上游映射能得出可播与否的结论
//
// 该接口不需要登录，免费歌匿名也能拿到地址，可作为常规验收口；
// 压扁逻辑的桩测试见 dispatch_test.go 的 TestCheckMusicPlayable
func TestLiveCheckMusic(t *testing.T) {
	if os.Getenv("NCM_LIVE") == "" {
		t.Skip("未设置 NCM_LIVE=1，跳过真实上游对拍")
	}
	result, err := newAPI().call(context.Background(), "/check/music", params{"id": "347230"}, "")
	if err != nil {
		t.Fatalf("调用失败: %v", err)
	}
	body, _ := result.Body.(map[string]any)
	if body["success"] != true {
		t.Fatalf("免费歌应当可播，实际 body=%v", body)
	}
	t.Logf("免费歌 347230 success=%v code=%v", body["success"], body["code"])
}

// TestLiveCloudUploadRequiresLogin 验证 /cloud 能解析 multipart，匿名时按未登录拒绝
//
// 真实上传会往账号云盘里塞歌，必须由用户在前端确认，所以只跑这一步；
// 完整链路见 cloud_test.go 的桩测试
func TestLiveCloudUploadRequiresLogin(t *testing.T) {
	if os.Getenv("NCM_LIVE") == "" {
		t.Skip("未设置 NCM_LIVE=1，跳过真实上游对拍")
	}
	body, contentType := cloudUploadBody(t)
	_, err := newAPI().upload(context.Background(), "", contentType, body)

	var detail *apiError
	if !errors.As(err, &detail) || detail.Status != http.StatusUnauthorized {
		t.Fatalf("错误 = %v，期望 401（匿名）", err)
	}
	t.Logf("匿名上传按预期被拒绝: code=%v msg=%s", detail.Code, detail.Message)
}
