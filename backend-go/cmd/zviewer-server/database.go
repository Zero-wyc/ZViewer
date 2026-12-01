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

// autoMigrateDatabase 在启动时补齐旧库结构，流程与 --upgrade-db 一致
// DB_AUTO_MIGRATE=0、库文件不存在、结构已是最新时跳过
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
	// 空库除建表还要建初始管理员，属于 bootstrap 的职责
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

// bootstrapFreshDatabase 初始化全新的库：建表、补索引、创建初始管理员
// 库文件不存在或空库时调用。初始密码随机，写入 initial-admin.txt（0600）并
// 打到日志，首次登录后应改密并删除该文件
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
