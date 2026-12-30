package api_test

import (
	"net/http"
	"strings"
	"testing"

	"zviewer/backend/internal/easytier"
)

func TestEasytierHintRejectsUnauthenticated(t *testing.T) {
	env := newTestEnv(t)
	defer env.teardown()

	if err := env.easytier.Update(easytier.Hint{
		Ready: true, NetworkName: "zviewer-room", NetworkSecret: "secret-room",
		HostVirtualIP: "10.126.126.1", HostPort: 3333, Scheme: "https",
	}); err != nil {
		t.Fatal(err)
	}
	resp := env.do(t, http.MethodGet, "/api/easytier/hint", "", nil)
	if resp.status != http.StatusUnauthorized {
		t.Fatalf("未登录应返回 401，得到 %d（%s）", resp.status, resp.raw)
	}
	if strings.Contains(resp.raw, "secret-room") {
		t.Fatal("未登录响应不能泄露网络密钥")
	}
}

func TestEasytierHintNotReady(t *testing.T) {
	env := newTestEnv(t)
	defer env.teardown()

	// 游客也属于已登录用户，未就绪时返回 ready=false 与原因。
	resp := env.do(t, http.MethodGet, "/api/easytier/hint", env.guestToken(t), nil)
	if resp.status != http.StatusOK {
		t.Fatalf("已登录游客应可访问，得到 %d（%s）", resp.status, resp.raw)
	}
	if resp.body["success"] != true {
		t.Fatalf("success 应为 true：%s", resp.raw)
	}
	hint, ok := resp.body["hint"].(map[string]any)
	if !ok {
		t.Fatalf("缺少 hint 对象：%s", resp.raw)
	}
	if hint["ready"] != false {
		t.Fatalf("未就绪时 ready 应为 false：%v", hint)
	}
	if reason, _ := hint["reason"].(string); reason == "" {
		t.Fatalf("未就绪时必须给出 reason：%v", hint)
	}
	if _, exists := hint["networkSecret"]; exists {
		t.Fatal("未就绪时不应返回网络密钥字段")
	}
}

func TestEasytierHintReadyReturnsFullHint(t *testing.T) {
	env := newTestEnv(t)
	defer env.teardown()
	if err := env.easytier.Update(easytier.Hint{
		Ready:         true,
		NetworkName:   "zviewer-room",
		NetworkSecret: "secret-room",
		Peers:         []string{"tcp://1.2.3.4:11010", "tcp://5.6.7.8:11010"},
		HostVirtualIP: "10.126.126.1",
		HostPort:      3333,
		Scheme:        "https",
	}); err != nil {
		t.Fatal(err)
	}

	id := env.seedUser(t, "viewer", "pass1234", "user", "active")
	token := env.token(t, id, "user", "viewer")
	for _, name := range []string{"账号", "游客"} {
		credential := token
		if name == "游客" {
			credential = env.guestToken(t)
		}
		resp := env.do(t, http.MethodGet, "/api/easytier/hint", credential, nil)
		if resp.status != http.StatusOK {
			t.Fatalf("%s应可读取提示，得到 %d（%s）", name, resp.status, resp.raw)
		}
		if resp.body["success"] != true {
			t.Fatalf("%s：success 应为 true：%s", name, resp.raw)
		}
		hint, ok := resp.body["hint"].(map[string]any)
		if !ok || hint["ready"] != true {
			t.Fatalf("%s：hint 应为就绪状态：%s", name, resp.raw)
		}
		if hint["networkName"] != "zviewer-room" || hint["networkSecret"] != "secret-room" {
			t.Fatalf("%s：网络凭据不对：%v", name, hint)
		}
		if hint["hostVirtualIP"] != "10.126.126.1" || hint["hostPort"] != float64(3333) || hint["scheme"] != "https" {
			t.Fatalf("%s：宿主地址信息不对：%v", name, hint)
		}
		if access, _ := hint["accessURL"].(string); !strings.Contains(access, "10.126.126.1:3333") {
			t.Fatalf("%s：accessURL 不对：%q", name, access)
		}
		peers, ok := hint["peers"].([]any)
		if !ok || len(peers) != 2 || peers[0] != "tcp://1.2.3.4:11010" {
			t.Fatalf("%s：peers 不对：%v", name, hint["peers"])
		}
		if updated, _ := hint["updatedAt"].(float64); updated <= 0 {
			t.Fatalf("%s：updatedAt 应为正数：%v", name, hint["updatedAt"])
		}
	}
}
