package piikbridge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// readUntil 读到第一条满足条件的消息为止，中途消息全部丢弃
//
// route 调度是异步的：route-update 先来一条 revision 0 的空分配，
// 再来带 candidate 的那条，只读一条会读到空的
func readUntil(
	t *testing.T,
	conn *websocket.Conn,
	kind string,
	predicate func(map[string]any) bool,
) map[string]any {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Until(deadline))
		_, data, err := conn.Read(ctx)
		cancel()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		var message map[string]any
		if err := json.Unmarshal(data, &message); err != nil {
			t.Fatalf("decode %s: %v", data, err)
		}
		if message["type"] != kind {
			continue
		}
		if predicate == nil || predicate(message) {
			return message
		}
	}
	t.Fatalf("没有等到期望的 %s", kind)
	return nil
}

func candidateOf(message map[string]any) map[string]any {
	candidate, _ := message["candidate"].(map[string]any)
	return candidate
}

func assignmentOf(message map[string]any) map[string]any {
	assignment, _ := message["assignment"].(map[string]any)
	return assignment
}

// TestShareHostStartsSharingAndAssignsViewer 走通服务端主干：
// 房主只进房不开播（roomOnly + roomSession）→ start-sharing → 观众接入 →
// 两端各自拿到同一条候选边
//
// 桥接层换了房间模型（自己的 roomId 与身份表），这条链路需要单独锁住
func TestShareHostStartsSharingAndAssignsViewer(t *testing.T) {
	bridge, server := newTestBridge(t)
	hostCred, err := bridge.Host("ROOMSHARE1")
	if err != nil {
		t.Fatalf("Host: %v", err)
	}

	hostTicket := bridge.signTicket("1", time.Now().Add(time.Minute))
	hostConn := dialSignal(t, server, hostTicket)
	// 先进房后开播：roomOnly 让认证不产生 publication，roomSession 才允许随后 start-sharing
	// 缺任意一个都会失败，见下面两条用例
	payload := hostAuth(hostCred)
	payload["roomOnly"] = true
	payload["roomSession"] = true
	kind, message := authenticate(t, hostConn, payload)
	if kind != "authenticated" {
		t.Fatalf("房主握手 = %q (%v)", kind, message)
	}
	hostPeerID, _ := message["peerId"].(string)
	if hostPeerID == "" {
		t.Fatalf("房主没有 peerId: %v", message)
	}

	send(t, hostConn, map[string]any{
		"type":            "start-sharing",
		"shareGeneration": "sggeneration01",
		"routePolicy": map[string]any{
			"peerOnly":             false,
			"topologyOptimization": true,
			"natPrediction":        false,
		},
	})
	started := readUntil(t, hostConn, "sharing-started", nil)
	if started["shareGeneration"] != "sggeneration01" {
		t.Fatalf("sharing-started 代际不对: %v", started)
	}

	viewerCred, err := bridge.Viewer("ROOMSHARE1")
	if err != nil {
		t.Fatalf("Viewer: %v", err)
	}
	viewerConn := dialSignal(t, server, "")
	kind, message = authenticate(t, viewerConn, viewerAuth(viewerCred))
	if kind != "authenticated" {
		t.Fatalf("观众握手 = %q (%v)", kind, message)
	}
	viewerPeerID, _ := message["peerId"].(string)
	if viewerPeerID == "" {
		t.Fatalf("观众没有 peerId: %v", message)
	}

	// 房主侧的新边挂在它下面
	hostUpdate := readUntil(t, hostConn, "route-update", func(m map[string]any) bool {
		return candidateOf(m) != nil
	})
	candidate := candidateOf(hostUpdate)
	if candidate["childPeerId"] != viewerPeerID {
		t.Fatalf("候选边的子节点 = %v，期望 %s", candidate["childPeerId"], viewerPeerID)
	}
	if connectionID, _ := candidate["connectionId"].(string); connectionID == "" {
		t.Fatalf("候选边没有 connectionId: %v", candidate)
	}
	children, _ := assignmentOf(hostUpdate)["childPeerIds"].([]any)
	if len(children) != 1 || children[0] != viewerPeerID {
		t.Fatalf("房主的下游 = %v，期望只有 %s", children, viewerPeerID)
	}

	// 观众侧的上游指向房主
	viewerUpdate := readUntil(t, viewerConn, "route-update", func(m map[string]any) bool {
		return candidateOf(m) != nil
	})
	upstream, _ := assignmentOf(viewerUpdate)["upstream"].(map[string]any)
	if upstream["kind"] != "peer" || upstream["peerId"] != hostPeerID {
		t.Fatalf("观众的上游 = %v，期望 peer/%s", upstream, hostPeerID)
	}
	if candidateOf(viewerUpdate)["connectionId"] != candidate["connectionId"] {
		t.Fatalf("两端拿到的 connectionId 不一致: %v / %v",
			candidateOf(viewerUpdate), candidate)
	}
}

// TestShareStartSharingNeedsRoomOnly 锁住协议细节：只带 roomSession 时，
// 认证会把 shareGeneration 自动填成 sessionID，随后的 start-sharing
// 撞上已有一个代际，只能拿到 sharing-start-failed
func TestShareStartSharingNeedsRoomOnly(t *testing.T) {
	bridge, server := newTestBridge(t)
	creds, err := bridge.Host("ROOMSHARE2")
	if err != nil {
		t.Fatalf("Host: %v", err)
	}
	conn := dialSignal(t, server, bridge.signTicket("1", time.Now().Add(time.Minute)))
	payload := hostAuth(creds)
	payload["roomSession"] = true
	if kind, message := authenticate(t, conn, payload); kind != "authenticated" {
		t.Fatalf("握手 = %q (%v)", kind, message)
	}

	send(t, conn, map[string]any{
		"type":            "start-sharing",
		"shareGeneration": "sggeneration02",
		"routePolicy": map[string]any{
			"peerOnly":             false,
			"topologyOptimization": true,
			"natPrediction":        false,
		},
	})
	failed := readUntil(t, conn, "sharing-start-failed", nil)
	if failed["code"] != "FORBIDDEN" {
		t.Fatalf("期望 FORBIDDEN，实际 %v", failed)
	}
}

// TestShareStartSharingRequiresRoomSession 没有 roomSession 时 start-sharing 直接被拒，
// 旧客户端走的就是这条路径，不能放行
func TestShareStartSharingRequiresRoomSession(t *testing.T) {
	bridge, server := newTestBridge(t)
	creds, err := bridge.Host("ROOMSHARE3")
	if err != nil {
		t.Fatalf("Host: %v", err)
	}
	conn := dialSignal(t, server, bridge.signTicket("1", time.Now().Add(time.Minute)))
	payload := hostAuth(creds)
	payload["roomOnly"] = true
	payload["roomSession"] = true
	if kind, message := authenticate(t, conn, payload); kind != "authenticated" {
		t.Fatalf("握手 = %q (%v)", kind, message)
	}

	// 重新连一条不带 roomSession 的会话，同一个 token 会顶掉上一条
	second := dialSignal(t, server, bridge.signTicket("1", time.Now().Add(time.Minute)))
	bare := hostAuth(creds)
	if kind, message := authenticate(t, second, bare); kind != "authenticated" {
		t.Fatalf("握手 = %q (%v)", kind, message)
	}

	send(t, second, map[string]any{
		"type":            "start-sharing",
		"shareGeneration": "sggeneration03",
		"routePolicy": map[string]any{
			"peerOnly":             false,
			"topologyOptimization": true,
			"natPrediction":        false,
		},
	})
	errorMessage := readUntil(t, second, "error", nil)
	if errorMessage["code"] != "FORBIDDEN" {
		t.Fatalf("期望 FORBIDDEN，实际 %v", errorMessage)
	}
}

// TestSignalSiteTicketInQuery 锁住「票据走 URL 参数」这条路径。
//
// 桌面壳把网页端放在 wails.localhost 的 iframe 里，属于第三方上下文，
// SameSite=Lax 的通行证 cookie 既写不进也回传不了，只能把票据拼在 /signal 上。
// 升级入口曾经一律拒绝任何 query，导致带票据的连接全被 404、两端都停在重连
// 循环里，观众永远拿不到画面——这里必须有一条用例盯着。
func TestSignalSiteTicketInQuery(t *testing.T) {
	bridge, server := newTestBridge(t)
	hostCred, err := bridge.Host("ROOMQUERY1")
	if err != nil {
		t.Fatalf("Host: %v", err)
	}
	header := http.Header{}
	header.Set("Origin", server.URL)
	conn, _, err := websocket.Dial(context.Background(),
		"ws"+strings.TrimPrefix(server.URL, "http")+SignalPath+"?site="+url.QueryEscape(bridge.SiteTicket("1")),
		&websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatalf("带 site 票据的升级被拒绝: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "") })
	payload := hostAuth(hostCred)
	payload["roomOnly"] = true
	payload["roomSession"] = true
	kind, message := authenticate(t, conn, payload)
	if kind != "authenticated" {
		t.Fatalf("握手 = %q (%v)", kind, message)
	}
	if peerID, _ := message["peerId"].(string); peerID == "" {
		t.Fatalf("没有 peerId: %v", message)
	}
}

// TestSignalRejectsUnknownQuery 其它参数仍然按字面端点拒绝，避免出现别名路径
func TestSignalRejectsUnknownQuery(t *testing.T) {
	_, server := newTestBridge(t)
	header := http.Header{}
	header.Set("Origin", server.URL)
	conn, _, err := websocket.Dial(context.Background(),
		"ws"+strings.TrimPrefix(server.URL, "http")+SignalPath+"?token=x",
		&websocket.DialOptions{HTTPHeader: header})
	if err == nil {
		_ = conn.Close(websocket.StatusNormalClosure, "")
		t.Fatal("带未知参数的升级应当被拒绝")
	}
}
