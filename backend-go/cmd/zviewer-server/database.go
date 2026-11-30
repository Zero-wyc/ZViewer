package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"

	"zviewer/backend/internal/config"
	"zviewer/backend/internal/db"
)

// 本文件负责启动期的数据库准备：结构自愈（AutoMigrate）、首次启动初始
// 化管理员与 schema 自检。只依赖 config 与 db，不碰 HTTP 与媒体。

// autoMigrateDatabase 是启动路径的结构自愈：版本更新后 schema.sql 多了表或列，
// 旧库在这里被自动补齐，用户不必先敲 `npm run db:upgrade`。
//
// 安全顺序与 `--upgrade-db` 完全一致（都走 db.AutoMigrate）：算差异 → 校验补列
// 可行 → VACUUM INTO 备份 → 事务内 DDL → VerifySchema 自检。三种情况直接放过：
//   - `DB_AUTO_MIGRATE=0`：人工接管，退回「拒绝启动 + 提示命令」；
//   - 库文件不存在：交给下面的首次启动初始化；
//   - 结构已是最新：什么都不做，也不产生备份。
func autoMigrateDatabase(cfg *config.Config) error {
	if !cfg.AutoMigrate {
		log.Printf("[db] DB_AUTO_MIGRATE=0：跳过启动期结构检查；结构不符时请手动执行 npm run db:upgrade")
		return nil
	}
	result, err := db.AutoMigrate(context.Background(), cfg.DatabasePath, cfg.SQLiteWAL)
	if err != nil {
		if errors.Is(err, db.ErrNotExist) {
			return nil
		}
		return err
	}
	// 库文件在但一张表都没有：可能是被外部工具创建的空文件，按首次启动处理
	// （空库除了建表还要建初始管理员，那属于 bootstrap 的职责）。
	if result.EmptyDatabase {
		log.Printf("[db] %s 里没有任何表，按首次启动初始化", cfg.DatabasePath)
		return bootstrapFreshDatabase(cfg)
	}
	if !result.Migrated() {
		return nil
	}
	log.Printf("[db] 检测到结构更新（版本升级）：已自动补建 %d 张表、%d 个列",
		len(result.Plan.MissingTables), result.Plan.ColumnCount())
	for _, line := range result.Plan.Describe() {
		log.Printf("[db]   %s", line)
	}
	if result.BackupPath != "" {
		log.Printf("[db]   改动前备份: %s", result.BackupPath)
	}
	return nil
}

// bootstrapFreshDatabase 初始化一个全新的库：建表、补索引、创建初始管理员。
//
// 只在库文件不存在时调用（见启动路径）。密码随机，写进
// `<CONFIG_DIR>/initial-admin.txt`（0600）并打到日志——用户首次登录后应改密并删掉该文件。
func bootstrapFreshDatabase(cfg *config.Config) error {
	ctx := context.Background()
	conn, err := db.OpenForInit(cfg.DatabasePath, cfg.SQLiteWAL)
	if err != nil {
		return err
	}
	defer conn.Close()

	if err := db.InitSchema(ctx, conn); err != nil {
		return err
	}
	if err := db.EnsureIndexes(ctx, conn); err != nil {
		return err
	}
	password, created, err := db.SeedAdmin(ctx, conn, "")
	if err != nil {
		return err
	}
	if created {
		path := filepath.Join(cfg.ConfigDir, "initial-admin.txt")
		content := "用户名: root\n密码: " + password + "\n\n首次登录后请立即修改密码，并删除本文件。\n"
		if werr := os.WriteFile(path, []byte(content), 0o600); werr != nil {
			return fmt.Errorf("写入初始密码文件失败: %w", werr)
		}
		log.Printf("[db] 已创建初始管理员 root，密码写入 %s", path)
	}
	return db.VerifySchema(conn)
}
