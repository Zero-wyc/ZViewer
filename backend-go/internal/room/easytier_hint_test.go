package room

import (
	"testing"

	"zviewer/backend/internal/easytier"
)

func TestPublishEasytierHintBroadcastsToClients(t *testing.T) {
	store := easytier.NewStore()
	hub := newFakeHub()
	hub.members[cliAgentsRoom] = []string{"cli-1", "cli-2"}
	svc := &Service{Hub: hub, Easytier: store}

	// 未就绪时也明确发 ready=false，让重连前的旧提示被清掉
	svc.PublishEasytierHint()
	for _, id := range []string{"cli-1", "cli-2"} {
		if !hub.hasDirect(id, "easytier-hint") {
			t.Fatalf("%s 未收到 easytier-hint", id)
		}
		payload, ok := hub.payloads[id+"|easytier-hint"][0].(map[string]any)
		if !ok || payload["ready"] != false {
			t.Fatalf("%s 载荷=%#v，期望 ready=false", id, hub.payloads[id+"|easytier-hint"][0])
		}
	}

	if err := store.Update(easytier.Hint{
		Ready:         true,
		NetworkName:   "zviewer-room",
		NetworkSecret: "secret-room",
		Peers:         []string{"tcp://10.0.0.2:11010"},
		HostVirtualIP: "10.126.126.1",
		HostPort:      3333,
		Scheme:        "https",
	}); err != nil {
		t.Fatal(err)
	}
	hub.direct = nil
	hub.payloads = make(map[string][]any)
	svc.PublishEasytierHint()
	hint, ok := hub.payloads["cli-1|easytier-hint"][0].(easytier.Hint)
	if !ok || !hint.Ready || hint.NetworkSecret != "secret-room" || hint.HostVirtualIP != "10.126.126.1" {
		t.Fatalf("CLI 收到的提示=%#v", hub.payloads["cli-1|easytier-hint"][0])
	}
}

func TestEmitEasytierHintOnlyTargetsSocket(t *testing.T) {
	store := easytier.NewStore()
	hub := newFakeHub()
	hub.members[cliAgentsRoom] = []string{"cli-1"}
	svc := &Service{Hub: hub, Easytier: store}

	svc.emitEasytierHint("cli-9")
	if !hub.hasDirect("cli-9", "easytier-hint") {
		t.Fatal("指定连接应收到提示")
	}
	if hub.hasDirect("cli-1", "easytier-hint") {
		t.Fatal("不应广播给未指定的连接")
	}
}
