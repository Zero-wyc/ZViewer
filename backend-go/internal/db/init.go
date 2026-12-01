package db

import (
	"context"
	"database/sql"
	_ "embed"
	"fmt"
	"strings"

	"golang.org/x/crypto/bcrypt"
)

// schemaSQL 是 TypeORM 生成物的逐字快照，只在 --init-db 里执行
//
//go:embed schema.sql
var schemaSQL string

// InitResult 描述一次初始化实际做了什么
type InitResult struct {
	TablesCreated int
	AdminUsername string
	AdminPassword string // 仅在本次新建了管理员时非空
}

// InitSchema 在空库上执行 schema.sql 建表
//
// 只由 --init-db 调用，正常启动走 VerifySchema；库里已有任何一张表时直接拒绝
func InitSchema(ctx context.Context, conn *sql.DB) error {
	var existing int
	if err := conn.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
	).Scan(&existing); err != nil {
		return fmt.Errorf("读取现有表失败: %w", err)
	}
	if existing > 0 {
		return fmt.Errorf("数据库里已有 %d 张表，--init-db 只用于空库；"+
			"若确认要重建，请先备份（--backup-db）再自行删除文件", existing)
	}

	for _, stmt := range splitStatements(schemaSQL) {
		if _, err := conn.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("建表失败: %w\n语句: %s", err, firstLine(stmt))
		}
	}
	return nil
}

// SeedAdmin 在 user 表为空时创建一个可登录的 root 账号
//
// 注册接口只创建 role=user、status=pending 的账号，新库无人可审批，自举只能走这里
// 初始密码固定为 root，库里只存 bcrypt 哈希；已有账号不会被重置
func SeedAdmin(ctx context.Context, conn *sql.DB, username string) (string, bool, error) {
	if username == "" {
		username = "root"
	}

	var count int
	if err := conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM "user"`).Scan(&count); err != nil {
		return "", false, fmt.Errorf("读取用户数失败: %w", err)
	}
	if count > 0 {
		return "", false, nil
	}

	password := "root"
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return "", false, fmt.Errorf("生成口令哈希失败: %w", err)
	}

	_, err = conn.ExecContext(ctx,
		`INSERT INTO "user" ("username", "passwordHash", "role", "status") VALUES (?, ?, 'root', 'active')`,
		username, string(hash),
	)
	if err != nil {
		return "", false, fmt.Errorf("创建初始管理员失败: %w", err)
	}
	return password, true, nil
}

// splitStatements 把 schema.sql 拆成单条语句，丢掉整行注释
//
// DDL 里没有含分号的字符串字面量，按分号切分安全；去掉注释让报错里的 firstLine 直接是 DDL
func splitStatements(script string) []string {
	parts := strings.Split(script, ";")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if stmt := stripLineComments(p); stmt != "" {
			out = append(out, stmt)
		}
	}
	return out
}

// stripLineComments 去掉 -- 开头的整行注释，用来判断这条语句是否只剩注释
func stripLineComments(s string) string {
	var b strings.Builder
	for _, line := range strings.Split(s, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "--") {
			continue
		}
		b.WriteString(line)
		b.WriteString("\n")
	}
	return strings.TrimSpace(b.String())
}

func firstLine(s string) string {
	for _, line := range strings.Split(s, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			return t
		}
	}
	return ""
}
