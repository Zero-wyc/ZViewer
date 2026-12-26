package db

import (
	"context"
	"database/sql"
	"fmt"
)

// IndexSpec 是一条由 Go 侧补建的索引
type IndexSpec struct {
	Name string
	DDL  string
}

// RequiredIndexes 是 TypeORM 建库时没有、Go 侧查询模式需要的索引
//
// 索引是纯性能结构，IF NOT EXISTS 幂等，不改任何行的语义；表结构本身仍然只校验不改
// danmaku_track 的取数都是 WHERE "roomId" = ? ORDER BY "id"，AUTOINCREMENT 主键使二级索引隐含 rowid
// 单列 (roomId) 即可同时满足过滤与排序
// session 的五个查询都带 "endedAt" IS NULL，部分索引只覆盖活跃行
// SQLite 仅在查询条件能推出索引谓词时才会使用它
var RequiredIndexes = []IndexSpec{
	{
		Name: "idx_danmaku_track_room",
		DDL:  `CREATE INDEX IF NOT EXISTS idx_danmaku_track_room ON "danmaku_track" ("roomId")`,
	},
	{
		Name: "idx_session_active_room",
		DDL:  `CREATE INDEX IF NOT EXISTS idx_session_active_room ON "session" ("roomId") WHERE "endedAt" IS NULL`,
	},
	{
		Name: "idx_session_active_socket",
		DDL:  `CREATE INDEX IF NOT EXISTS idx_session_active_socket ON "session" ("socketId") WHERE "endedAt" IS NULL`,
	},
	// 一条 socket 任意时刻至多一条活跃会话（房主或观众）。
	{
		Name: "idx_session_single_active_socket",
		DDL:  `CREATE UNIQUE INDEX IF NOT EXISTS idx_session_single_active_socket ON "session" ("socketId") WHERE "endedAt" IS NULL`,
	},
	// 一个房间至多一个活跃房主会话。
	{
		Name: "idx_session_single_active_sharer",
		DDL:  `CREATE UNIQUE INDEX IF NOT EXISTS idx_session_single_active_sharer ON "session" ("roomId") WHERE "endedAt" IS NULL AND "role" = 'sharer'`,
	},
}

// dedupeActiveSessions 在建唯一索引前清理历史脏数据：
// 同一 socket 只保留最新一条活跃会话，同一房间只保留最新一条活跃 sharer。
func dedupeActiveSessions(ctx context.Context, conn *sql.DB) error {
	stmts := []string{
		`UPDATE "session" SET "endedAt" = datetime('now')
		 WHERE "endedAt" IS NULL AND "id" NOT IN (
		   SELECT MAX("id") FROM "session" WHERE "endedAt" IS NULL GROUP BY "socketId"
		 )`,
		`UPDATE "session" SET "endedAt" = datetime('now')
		 WHERE "endedAt" IS NULL AND "role" = 'sharer' AND "id" NOT IN (
		   SELECT MAX("id") FROM "session" WHERE "endedAt" IS NULL AND "role" = 'sharer' GROUP BY "roomId"
		 )`,
	}
	for _, stmt := range stmts {
		if _, err := conn.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("清理重复活跃会话失败: %w", err)
		}
	}
	return nil
}

// EnsureIndexes 幂等地补建 RequiredIndexes，启动时调用一次
func EnsureIndexes(ctx context.Context, conn *sql.DB) error {
	if err := dedupeActiveSessions(ctx, conn); err != nil {
		return err
	}
	for _, spec := range RequiredIndexes {
		if _, err := conn.ExecContext(ctx, spec.DDL); err != nil {
			return fmt.Errorf("创建索引 %s 失败: %w", spec.Name, err)
		}
	}
	return nil
}
