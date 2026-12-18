package webgui

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// 关闭后继续广播、重复取消订阅都不能 panic：旧实现里 broadcast 与 closeAll
// 并发时可能向已关闭 channel 发送，直接把整个桌面壳带崩。
func TestHubBroadcastAfterCloseAllAndCancel(t *testing.T) {
	h := newHub()
	channel, cancel := h.subscribe()
	h.broadcast("update", map[string]any{"n": 1})
	select {
	case message := <-channel:
		if message.event != "update" {
			t.Fatalf("事件名不对：%q", message.event)
		}
	default:
		t.Fatal("广播后没有收到事件")
	}
	h.closeAll()
	if _, ok := <-channel; ok {
		t.Fatal("closeAll 后通道应已关闭")
	}
	h.broadcast("after-close", nil)
	cancel()
	cancel()
}

func TestHubConcurrentSubscribeBroadcastClose(t *testing.T) {
	h := newHub()
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				ch, cancel := h.subscribe()
				h.broadcast("tick", 1)
				select {
				case <-ch:
				default:
				}
				cancel()
			}
		}()
	}
	for i := 0; i < 100; i++ {
		h.broadcast("tick", 2)
	}
	h.closeAll()
	close(stop)
	wg.Wait()
	h.broadcast("after", 3)
}

func TestDecodeJSONRequiresJSONContentType(t *testing.T) {
	var body struct {
		Action string `json:"action"`
	}
	req := httptest.NewRequest("POST", "/", strings.NewReader(`{"action":"start"}`))
	req.Header.Set("Content-Type", "text/plain")
	if err := decodeJSON(req, &body); err == nil {
		t.Fatal("非 application/json 的请求应被拒绝")
	}
	req = httptest.NewRequest("POST", "/", strings.NewReader(`{"action":"start"}`))
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	if err := decodeJSON(req, &body); err != nil {
		t.Fatalf("application/json 应通过：%v", err)
	}
	if body.Action != "start" {
		t.Fatalf("解析结果不对：%q", body.Action)
	}
}

func TestClientIPHonorsLoopbackProxyHeaders(t *testing.T) {
	req := httptest.NewRequest("POST", "/", nil)
	req.RemoteAddr = "127.0.0.1:5000"
	req.Header.Set("CF-Connecting-IP", "203.0.113.7")
	if got := clientIP(req); got != "203.0.113.7" {
		t.Fatalf("回环反代应采信 CF-Connecting-IP，实际 %q", got)
	}
	req = httptest.NewRequest("POST", "/", nil)
	req.RemoteAddr = "127.0.0.1:5000"
	req.Header.Set("X-Forwarded-For", "198.51.100.9, 10.0.0.1")
	if got := clientIP(req); got != "198.51.100.9" {
		t.Fatalf("回环反代应取 XFF 第一段，实际 %q", got)
	}
	// 公网直连不能采信转发头，否则攻击者可伪造 IP 绕过登录限速。
	req = httptest.NewRequest("POST", "/", nil)
	req.RemoteAddr = "198.51.100.20:4321"
	req.Header.Set("CF-Connecting-IP", "1.2.3.4")
	if got := clientIP(req); got != "198.51.100.20" {
		t.Fatalf("公网直连应使用 RemoteAddr，实际 %q", got)
	}
}

// 数据库文件损坏时仍保留 root/root 兜底，且失败文案不能带出底层驱动错误。
func TestVerifyAdminLoginBrokenDatabaseKeepsFallback(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "config")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "dev.sqlite"), []byte("not a sqlite database"), 0o644); err != nil {
		t.Fatal(err)
	}
	if verdict := verifyAdminLogin(root, "root", "root"); !verdict.OK {
		t.Fatalf("库损坏时应保留 root/root 兜底：%s", verdict.Reason)
	}
	verdict := verifyAdminLogin(root, "root", "wrong")
	if verdict.OK {
		t.Fatal("错误密码不应通过")
	}
	if !strings.Contains(verdict.Reason, "数据库暂不可用") {
		t.Errorf("失败原因应提示数据库暂不可用，实际：%q", verdict.Reason)
	}
	if strings.Contains(strings.ToLower(verdict.Reason), "sqlite") || strings.Contains(verdict.Reason, root) {
		t.Errorf("失败原因泄露了底层错误细节：%q", verdict.Reason)
	}
}
