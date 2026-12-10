package room

import (
	"context"
	"testing"
)

// 房主超过宽限期没回来，房间应转入无主持而不是关闭——这是「房主下线不影响观看」的核心
func TestHostGraceMarksHostlessInsteadOfClosing(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHL01", int64p(1), 10, false)
	t.Cleanup(func() { env.svc.CancelReconnectTimer("ROOMHL01") })

	env.svc.CloseAfterHostGrace(ctx, nil, "ROOMHL01", "host-socket")

	if !env.svc.IsHostless("ROOMHL01") {
		t.Fatal("房主超时后房间应转入无主持")
	}
	if !env.hub.hasRoomEvent("ROOMHL01", "host-changed") {
		t.Error("转入无主持时应广播 host-changed")
	}
	if env.hub.hasRoomEvent("ROOMHL01", "room-closed") {
		t.Error("房主超时不应关闭房间")
	}
	if len(env.hub.kicked) != 0 {
		t.Errorf("房主超时不应踢人，实际踢了 %v", env.hub.kicked)
	}
	room, err := env.svc.Rooms.FindByRoomID(ctx, "ROOMHL01")
	if err != nil || room == nil || room.Status != "active" {
		t.Fatalf("房间状态应保持 active，room=%v err=%v", room, err)
	}
}

// 无主持房间到期时只要还有人，就应续期而不是关房
func TestHostlessRoomSurvivesWhileMembersPresent(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHL02", int64p(1), 10, false)
	t.Cleanup(func() { env.svc.CancelReconnectTimer("ROOMHL02") })
	env.svc.markHostless("ROOMHL02")
	env.hub.members["ROOMHL02"] = []string{"viewer-1", "viewer-2"}

	env.svc.CloseHostlessRoom(ctx, nil, "ROOMHL02", "host-socket")

	if env.hub.hasRoomEvent("ROOMHL02", "room-closed") {
		t.Error("房间里还有人时不应关房")
	}
	if !env.svc.IsHostless("ROOMHL02") {
		t.Error("无主持标记应保留")
	}
	if !env.svc.HasReconnectTimer("ROOMHL02") {
		t.Error("续期应重新挂上回收定时器")
	}
}

// 无主持且房间空了，才按开关关房
func TestHostlessRoomClosesWhenEmpty(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMHL03", int64p(1), 10, false)
	env.svc.markHostless("ROOMHL03")

	env.svc.CloseHostlessRoom(ctx, nil, "ROOMHL03", "host-socket")

	if !env.hub.hasRoomEvent("ROOMHL03", "room-closed") {
		t.Error("无主持且无人时应关房")
	}
	if env.svc.IsHostless("ROOMHL03") {
		t.Error("房间关闭后应清掉无主持标记")
	}
}

// 房主回来后应清除无主持标记并广播 hosted
func TestClearHostlessOnHostReturn(t *testing.T) {
	env := newTestEnv(t)
	env.insertRoom(t, "ROOMHL04", int64p(1), 10, false)
	env.svc.markHostless("ROOMHL04")
	before := len(env.hub.rooms)

	env.svc.clearHostless("ROOMHL04")

	if env.svc.IsHostless("ROOMHL04") {
		t.Error("房主回来后应清除无主持标记")
	}
	found := false
	for _, e := range env.hub.rooms[before:] {
		if e == "ROOMHL04|host-changed" {
			found = true
		}
	}
	if !found {
		t.Error("房主回来应广播 host-changed")
	}
}

// markHostless 必须幂等：重复调用不重复广播
func TestMarkHostlessIsIdempotent(t *testing.T) {
	env := newTestEnv(t)
	env.insertRoom(t, "ROOMHL05", int64p(1), 10, false)
	t.Cleanup(func() { env.svc.CancelReconnectTimer("ROOMHL05") })

	env.svc.markHostless("ROOMHL05")
	first := len(env.hub.rooms)
	env.svc.markHostless("ROOMHL05")

	if len(env.hub.rooms) != first {
		t.Errorf("重复 markHostless 不应重复广播，新增 %d 条", len(env.hub.rooms)-first)
	}
}
