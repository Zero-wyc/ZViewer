package db

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// newTestDB 建一个只含 danmaku_track 与 session 的最小库
//
// 不走 Open：它会跑 VerifySchema 要求 16 张表齐全，这里只需要索引与备份
func newTestDB(t *testing.T) *sql.DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "t.sqlite")
	conn, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path))
	if err != nil {
		t.Fatalf("打开临时库失败: %v", err)
	}
	t.Cleanup(func() { conn.Close() })

	if _, err := conn.Exec(`
		CREATE TABLE IF NOT EXISTS "danmaku_track" (
			id INTEGER PRIMARY KEY AUTOINCREMENT, "roomId" TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS "session" (
			id INTEGER PRIMARY KEY AUTOINCREMENT, "roomId" TEXT NOT NULL,
			"socketId" TEXT NOT NULL, "role" TEXT, "endedAt" datetime
		);
	`); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	return conn
}

func TestEnsureIndexesIsIdempotent(t *testing.T) {
	conn := newTestDB(t)
	ctx := context.Background()

	// 连跑三次，第二次起是空操作（IF NOT EXISTS），不能报错
	for i := 0; i < 3; i++ {
		if err := EnsureIndexes(ctx, conn); err != nil {
			t.Fatalf("第 %d 次 EnsureIndexes 失败: %v", i+1, err)
		}
	}

	for _, spec := range RequiredIndexes {
		var name string
		err := conn.QueryRowContext(ctx,
			`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`, spec.Name).Scan(&name)
		if err != nil {
			t.Fatalf("索引 %s 未创建: %v", spec.Name, err)
		}
	}
}

// 部分索引必须被查询计划用上
func TestSessionPartialIndexIsUsed(t *testing.T) {
	conn := newTestDB(t)
	ctx := context.Background()
	if err := EnsureIndexes(ctx, conn); err != nil {
		t.Fatalf("EnsureIndexes: %v", err)
	}

	rows, err := conn.QueryContext(ctx,
		`EXPLAIN QUERY PLAN SELECT * FROM "session" WHERE "roomId" = ? AND "role" = ? AND "endedAt" IS NULL LIMIT 1`,
		"r1", "host")
	if err != nil {
		t.Fatalf("EXPLAIN 失败: %v", err)
	}
	defer rows.Close()

	var plan strings.Builder
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatalf("读取查询计划失败: %v", err)
		}
		plan.WriteString(detail)
		plan.WriteString("\n")
	}
	if !strings.Contains(plan.String(), "idx_session_active_room") {
		t.Fatalf("查询计划没有用上部分索引，实际计划:\n%s", plan.String())
	}
}

func TestBackupProducesReadableSnapshot(t *testing.T) {
	conn := newTestDB(t)
	ctx := context.Background()
	if _, err := conn.ExecContext(ctx, `INSERT INTO "danmaku_track" ("roomId") VALUES ('r1'), ('r2')`); err != nil {
		t.Fatalf("写测试数据失败: %v", err)
	}

	dest := filepath.Join(t.TempDir(), "backup.sqlite")
	if err := Backup(ctx, conn, dest); err != nil {
		t.Fatalf("Backup: %v", err)
	}
	if info, err := os.Stat(dest); err != nil || info.Size() == 0 {
		t.Fatalf("备份文件异常: %v", err)
	}

	snap, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dest))
	if err != nil {
		t.Fatalf("打开备份失败: %v", err)
	}
	defer snap.Close()
	var n int
	if err := snap.QueryRow(`SELECT COUNT(*) FROM "danmaku_track"`).Scan(&n); err != nil {
		t.Fatalf("读备份失败: %v", err)
	}
	if n != 2 {
		t.Fatalf("备份内容不一致，期望 2 行，实际 %d", n)
	}

	// 目标已存在时拒绝，不覆盖上一份备份
	if err := Backup(ctx, conn, dest); err == nil {
		t.Fatal("目标已存在时 Backup 应报错")
	}
}

// 历史库可能留下同一 socket 多条活跃会话或同房间多个活跃 sharer；
// 启动补建唯一索引前必须先收尾旧数据，建完后再插入重复活跃行应被拒绝。
func TestEnsureIndexesDeduplicatesActiveSessions(t *testing.T) {
	conn := newTestDB(t)
	ctx := context.Background()
	stmts := []string{
		`INSERT INTO "session" ("roomId","socketId","role") VALUES ('r1','s1','viewer')`,
		`INSERT INTO "session" ("roomId","socketId","role") VALUES ('r2','s1','viewer')`,
		`INSERT INTO "session" ("roomId","socketId","role") VALUES ('r1','h1','sharer')`,
		`INSERT INTO "session" ("roomId","socketId","role") VALUES ('r1','h2','sharer')`,
		`INSERT INTO "session" ("roomId","socketId","role","endedAt") VALUES ('r1','old','viewer',datetime('now'))`,
	}
	for _, stmt := range stmts {
		if _, err := conn.ExecContext(ctx, stmt); err != nil {
			t.Fatalf("准备历史数据失败: %v", err)
		}
	}
	if err := EnsureIndexes(ctx, conn); err != nil {
		t.Fatalf("EnsureIndexes 应能清理重复活跃会话: %v", err)
	}

	var activeSocket int
	if err := conn.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM "session" WHERE "socketId"='s1' AND "endedAt" IS NULL`,
	).Scan(&activeSocket); err != nil {
		t.Fatalf("统计失败: %v", err)
	}
	if activeSocket != 1 {
		t.Fatalf("同一 socket 活跃会话 = %d, want 1（保留最新一条）", activeSocket)
	}
	var activeSharer int
	if err := conn.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM "session" WHERE "roomId"='r1' AND "role"='sharer' AND "endedAt" IS NULL`,
	).Scan(&activeSharer); err != nil {
		t.Fatalf("统计失败: %v", err)
	}
	if activeSharer != 1 {
		t.Fatalf("同房间活跃 sharer = %d, want 1", activeSharer)
	}

	// 唯一约束必须真正拦截新的重复活跃行
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO "session" ("roomId","socketId","role") VALUES ('r3','s1','viewer')`,
	); err == nil {
		t.Fatal("同一 socket 的第二条活跃会话应被唯一索引拒绝")
	}
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO "session" ("roomId","socketId","role") VALUES ('r1','h3','sharer')`,
	); err == nil {
		t.Fatal("同一房间的第二个活跃 sharer 应被唯一索引拒绝")
	}
}
