package db

import (
	"context"
	"database/sql"
	"fmt"
	"os"
)

// Backup 用 VACUUM INTO 生成一致性快照
//
// WAL 模式下已提交未 checkpoint 的事务只存在于 -wal 旁文件，单拷主文件会静默丢数据
// 目标文件必须不存在，SQLite 不覆盖已有文件
func Backup(ctx context.Context, conn *sql.DB, dest string) error {
	if _, err := os.Stat(dest); err == nil {
		return fmt.Errorf("备份目标已存在，不做覆盖: %s", dest)
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("备份目标不可用: %s: %w", dest, err)
	}

	if _, err := conn.ExecContext(ctx, `VACUUM INTO ?`, dest); err != nil {
		return fmt.Errorf("生成备份失败: %w", err)
	}

	info, err := os.Stat(dest)
	if err != nil {
		return fmt.Errorf("备份写入后无法读取: %w", err)
	}
	if info.Size() == 0 {
		return fmt.Errorf("备份文件为空: %s", dest)
	}
	return nil
}
