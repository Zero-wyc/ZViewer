package store

import (
	"context"
	"database/sql"
	"errors"
	"testing"

	_ "modernc.org/sqlite"
)

func newSessionStore(t *testing.T) (*sql.DB, *Sessions) {
	t.Helper()
	conn, err := sql.Open("sqlite", "file::memory:?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("打开内存库失败: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetMaxOpenConns(1)
	for _, stmt := range []string{
		`CREATE TABLE "room" (
		  "roomId" varchar PRIMARY KEY NOT NULL,
		  "status" varchar NOT NULL DEFAULT ('active'),
		  "maxViewers" integer NOT NULL DEFAULT (10)
		)`,
		`CREATE TABLE "session" (
		  "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
		  "roomId" varchar NOT NULL,
		  "socketId" varchar NOT NULL,
		  "role" varchar NOT NULL,
		  "userId" integer,
		  "guestId" varchar,
		  "startedAt" datetime NOT NULL DEFAULT (datetime('now')),
		  "endedAt" datetime
		)`,
		`CREATE UNIQUE INDEX "idx_session_single_active_socket" ON "session" ("socketId") WHERE "endedAt" IS NULL`,
		`CREATE UNIQUE INDEX "idx_session_single_active_sharer" ON "session" ("roomId") WHERE "endedAt" IS NULL AND "role" = 'sharer'`,
	} {
		if _, err := conn.Exec(stmt); err != nil {
			t.Fatalf("建表失败: %v", err)
		}
	}
	return conn, NewSessions(conn)
}

func TestAdmitViewerTransactionalGuards(t *testing.T) {
	conn, sessions := newSessionStore(t)
	ctx := context.Background()
	if _, err := conn.Exec(`INSERT INTO "room" ("roomId","status","maxViewers") VALUES ('r1','active',1),('r2','closed',10)`); err != nil {
		t.Fatalf("插入房间失败: %v", err)
	}

	// 不存在/已关闭的房间统一返回 ErrSessionRoomClosed
	if _, err := sessions.AdmitViewer(ctx, AdmitViewerParams{RoomID: "missing", SocketID: "s0"}); !errors.Is(err, ErrSessionRoomClosed) {
		t.Fatalf("房间不存在 err=%v, want ErrSessionRoomClosed", err)
	}
	if _, err := sessions.AdmitViewer(ctx, AdmitViewerParams{RoomID: "r2", SocketID: "s0"}); !errors.Is(err, ErrSessionRoomClosed) {
		t.Fatalf("已关闭房间 err=%v, want ErrSessionRoomClosed", err)
	}

	uid := int64(7)
	guest := "g-1"
	sess, err := sessions.AdmitViewer(ctx, AdmitViewerParams{RoomID: "r1", SocketID: "s1", UserID: &uid, GuestID: &guest})
	if err != nil {
		t.Fatalf("准入失败: %v", err)
	}
	if sess.GuestID != nil {
		t.Fatalf("登录用户不应记录 guestId，实际 %q", *sess.GuestID)
	}
	// 房间满员在事务内拦截
	if _, err := sessions.AdmitViewer(ctx, AdmitViewerParams{RoomID: "r1", SocketID: "s2"}); !errors.Is(err, ErrSessionRoomFull) {
		t.Fatalf("满员 err=%v, want ErrSessionRoomFull", err)
	}
	// 同一 socket 已有活跃会话时插入冲突行映射为 ErrSessionConflict
	if _, err := conn.Exec(`UPDATE "room" SET "maxViewers"=10 WHERE "roomId"='r1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := sessions.AdmitViewer(ctx, AdmitViewerParams{RoomID: "r1", SocketID: "s1"}); !errors.Is(err, ErrSessionConflict) {
		t.Fatalf("重复 socket err=%v, want ErrSessionConflict", err)
	}
}

func TestEndActiveBySocketReturnsEndedSessions(t *testing.T) {
	conn, sessions := newSessionStore(t)
	ctx := context.Background()
	if _, err := conn.Exec(`INSERT INTO "room" ("roomId") VALUES ('r1')`); err != nil {
		t.Fatalf("插入房间失败: %v", err)
	}
	if err := sessions.Create(ctx, &Session{RoomID: "r1", SocketID: "s1", Role: SessionRoleViewer}); err != nil {
		t.Fatalf("创建会话失败: %v", err)
	}
	ended, err := sessions.EndActiveBySocket(ctx, "s1")
	if err != nil {
		t.Fatalf("结束会话失败: %v", err)
	}
	if len(ended) != 1 || ended[0].RoomID != "r1" || ended[0].EndedAt == nil {
		t.Fatalf("返回的已结束会话不符: %+v", ended)
	}
	// 再次结束没有活跃行
	ended, err = sessions.EndActiveBySocket(ctx, "s1")
	if err != nil || len(ended) != 0 {
		t.Fatalf("重复结束应返回空: %+v %v", ended, err)
	}
	// 同一 socket 结束后可以重新创建活跃会话
	if err := sessions.Create(ctx, &Session{RoomID: "r1", SocketID: "s1", Role: SessionRoleViewer}); err != nil {
		t.Fatalf("结束后应可重新创建: %v", err)
	}
}
