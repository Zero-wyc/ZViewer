package piikbridge

import (
	"context"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// 复现「刷新页面后换 clientId 重连」的两种时序：
//   1. 旧连接还挂着（页面强刷 / 隧道抖动 / 进程被强杀，服务端尚未感知）
//   2. 旧连接已经正常关闭
//
// 前端每次加载都会随机生成 clientId，所以这两条路都走「同一个人、不同 clientId」。
func TestHostReconnectAfterReload(t *testing.T) {
	t.Run("旧连接未关闭", func(t *testing.T) {
		bridge, server := newTestBridge(t)
		creds, err := bridge.Host("ROOM_RELOAD1")
		if err != nil {
			t.Fatalf("Host: %v", err)
		}
		ticket := bridge.signTicket("1", time.Now().Add(time.Minute))
		first := dialSignal(t, server, ticket)
		if kind, message := authenticate(t, first, hostAuth(creds)); kind != "authenticated" {
			t.Fatalf("first host auth = %s %v", kind, message)
		}

		// 刷新后：新页面、新 clientId，旧 WS 尚未被服务端判定断开。
		payload := hostAuth(creds)
		payload["clientId"] = "host-client-2"
		second := dialSignal(t, server, ticket)
		kind, message := authenticate(t, second, payload)
		t.Logf("second auth => %s %v", kind, message)
	})
}

func TestViewerReconnectAfterReload(t *testing.T) {
	t.Run("旧连接未关闭", func(t *testing.T) {
		bridge, server := newTestBridge(t)
		creds, err := bridge.Host("ROOM_RELOAD2")
		if err != nil {
			t.Fatalf("Host: %v", err)
		}
		ticket := bridge.signTicket("1", time.Now().Add(time.Minute))
		host := dialSignal(t, server, ticket)
		if kind, message := authenticate(t, host, hostAuth(creds)); kind != "authenticated" {
			t.Fatalf("host auth = %s %v", kind, message)
		}

		viewerCreds, err := bridge.Viewer("ROOM_RELOAD2")
		if err != nil {
			t.Fatalf("Viewer: %v", err)
		}
		first := dialSignal(t, server, "")
		if kind, message := authenticate(t, first, viewerAuth(viewerCreds)); kind != "authenticated" {
			t.Fatalf("first viewer auth = %s %v", kind, message)
		}

		payload := viewerAuth(viewerCreds)
		payload["clientId"] = "viewer-client-2"
		second := dialSignal(t, server, "")
		kind, message := authenticate(t, second, payload)
		t.Logf("second viewer auth => %s %v", kind, message)
	})
}

func TestHostReconnectAfterClose(t *testing.T) {
	bridge, server := newTestBridge(t)
	creds, err := bridge.Host("ROOM_RELOAD3")
	if err != nil {
		t.Fatalf("Host: %v", err)
	}
	ticket := bridge.signTicket("1", time.Now().Add(time.Minute))
	first := dialSignal(t, server, ticket)
	if kind, message := authenticate(t, first, hostAuth(creds)); kind != "authenticated" {
		t.Fatalf("first host auth = %s %v", kind, message)
	}
	_ = first.Close(websocket.StatusNormalClosure, "reload")
	time.Sleep(300 * time.Millisecond)

	payload := hostAuth(creds)
	payload["clientId"] = "host-client-2"
	second := dialSignal(t, server, ticket)
	kind, message := authenticate(t, second, payload)
	t.Logf("after close, new clientId => %s %v", kind, message)
}

// 同 clientId 重连（修复后的正常路径）：服务端应替换旧会话并踢掉旧连接，
// 而不是拒绝。
func TestHostReconnectWithSameClientID(t *testing.T) {
	bridge, server := newTestBridge(t)
	creds, err := bridge.Host("ROOM_RELOAD4")
	if err != nil {
		t.Fatalf("Host: %v", err)
	}
	ticket := bridge.signTicket("1", time.Now().Add(time.Minute))
	first := dialSignal(t, server, ticket)
	if kind, message := authenticate(t, first, hostAuth(creds)); kind != "authenticated" {
		t.Fatalf("first host auth = %s %v", kind, message)
	}

	second := dialSignal(t, server, ticket)
	kind, message := authenticate(t, second, hostAuth(creds))
	if kind != "authenticated" {
		t.Fatalf("same clientId reconnect = %s %v, want authenticated", kind, message)
	}
	// 旧连接会先收到若干广播，读到关闭帧为止，判断关闭码是否是 4001。
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var status websocket.StatusCode
	for {
		_, _, readErr := first.Read(ctx)
		if readErr == nil {
			continue
		}
		status = websocket.CloseStatus(readErr)
		break
	}
	if status != 4001 {
		t.Fatalf("replaced connection close = %v, want 4001", status)
	}
}
