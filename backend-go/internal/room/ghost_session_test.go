package room

import (
	"context"
	"testing"

	"zviewer/backend/internal/store"
)

func insertViewerSession(t *testing.T, env *testEnv, roomID, socketID string) {
	t.Helper()
	err := env.svc.Sessions.Create(context.Background(), &store.Session{
		RoomID: roomID, SocketID: socketID, Role: store.SessionRoleViewer,
	})
	if err != nil {
		t.Fatalf("写入观众会话失败: %v", err)
	}
}

// 幽灵会话：session 行还在（endedAt IS NULL），但 socket 早就不在了。
// 进程重启、崩溃、代理吞掉 FIN 都会留下它。它不该继续占人数名额。
func TestAdmitViewerIgnoresGhostSessions(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMGHST", int64p(1), 1, false)

	// 上一个进程留下的观众：DB 里 active，Hub 里没有这条连接。
	insertViewerSession(t, env, "ROOMGHST", "ghost-sock")
	env.hub.online["v1"] = true

	if _, err := env.svc.AdmitViewer(ctx, "v1", "ROOMGHST", int64p(9), nil); err != nil {
		t.Fatalf("房间实际没人，应有空位，实际 err=%v", err)
	}

	// 幽灵行必须被收尾，否则下次刷新列表又会被它占住。
	var open int
	if err := env.db.QueryRow(
		`SELECT COUNT(*) FROM "session" WHERE "roomId"='ROOMGHST' AND "endedAt" IS NULL`,
	).Scan(&open); err != nil {
		t.Fatalf("统计失败: %v", err)
	}
	if open != 1 {
		t.Fatalf("仍在场的会话 = %d, want 1（只剩刚进来的 v1）", open)
	}

	count, err := env.svc.ViewerCount(ctx, "ROOMGHST")
	if err != nil {
		t.Fatalf("统计观众失败: %v", err)
	}
	if count != 1 {
		t.Fatalf("在线观众 = %d, want 1", count)
	}
}

// 在线观众占满时仍然要挡：过滤只针对「socket 已不在」的记录，
// 不能把真人当成幽灵放过去。
func TestAdmitViewerStillRejectsWhenRealViewerPresent(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMREAL", int64p(1), 1, false)
	env.hub.online["v1"] = true
	env.hub.online["v2"] = true

	if _, err := env.svc.AdmitViewer(ctx, "v1", "ROOMREAL", int64p(5), nil); err != nil {
		t.Fatalf("第一人应可进入: %v", err)
	}
	if _, err := env.svc.AdmitViewer(ctx, "v2", "ROOMREAL", int64p(6), nil); err != ErrRoomFull {
		t.Fatalf("真人在场时应拒绝第二人，实际 err=%v", err)
	}
}

// 批量口径（列表页用）与准入一致：幽灵不计入、并被顺手清理。
func TestOnlineViewerCountsMatchesAdmission(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMLIST", int64p(1), 10, false)
	env.hub.online["live-sock"] = true

	insertViewerSession(t, env, "ROOMLIST", "live-sock")
	insertViewerSession(t, env, "ROOMLIST", "dead-sock")

	counts, err := env.svc.OnlineViewerCounts(ctx, []string{"ROOMLIST"})
	if err != nil {
		t.Fatalf("统计在线观众失败: %v", err)
	}
	if counts["ROOMLIST"] != 1 {
		t.Fatalf("在线观众 = %d, want 1", counts["ROOMLIST"])
	}
}

// 启动清场：所有仍在场的会话一次收尾（重启后 socket 全部不存在）。
func TestEndAllActiveClosesEveryOpenSession(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.insertRoom(t, "ROOMBOOT", int64p(1), 10, false)
	for _, sock := range []string{"a", "b", "c"} {
		insertViewerSession(t, env, "ROOMBOOT", sock)
	}

	n, err := env.svc.Sessions.EndAllActive(ctx)
	if err != nil {
		t.Fatalf("清场失败: %v", err)
	}
	if n != 3 {
		t.Fatalf("回收条数 = %d, want 3", n)
	}
	if count, _ := env.svc.ViewerCount(ctx, "ROOMBOOT"); count != 0 {
		t.Fatalf("清场后在线观众 = %d, want 0", count)
	}
}
