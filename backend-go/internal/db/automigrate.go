package db

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// keepAutoBackups 是自动备份的保留份数，含刚生成的那一份
const keepAutoBackups = 3

// AutoMigrateResult 是一次自动迁移的结果
type AutoMigrateResult struct {
	// Plan 是本次补的表与列，结构已最新时非 nil 且 Empty() 为真
	Plan *UpgradePlan
	// BackupPath 是改动前的一致性备份，没有改动时为空
	BackupPath string
	// EmptyDatabase 表示库文件存在但没有任何表，调用方应改走首次初始化
	EmptyDatabase bool
}

// Migrated 报告本次是否真的改了库
func (r *AutoMigrateResult) Migrated() bool {
	return r != nil && r.Plan != nil && !r.Plan.Empty()
}

// AutoMigrate 在启动路径上把旧结构补到当前 schema
//
// 判定依据是 PlanUpgrade 算出的真实差异而非版本号，结构没变时只多花几次 PRAGMA 查询
// 库文件不存在返回 ErrNotExist，存在但没有表返回 EmptyDatabase，两种情况都交给首次初始化
func AutoMigrate(ctx context.Context, path string, wal bool) (*AutoMigrateResult, error) {
	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: %s", ErrNotExist, path)
		}
		return nil, fmt.Errorf("数据库不可访问: %s: %w", path, err)
	}

	// 迁移期其他进程可能持锁，OpenForInit 的 DSN 已带 busy_timeout
	conn, err := OpenForInit(path, wal)
	if err != nil {
		return nil, err
	}
	defer conn.Close()

	existing, err := ExistingTables(conn)
	if err != nil {
		return nil, err
	}
	if len(existing) == 0 {
		return &AutoMigrateResult{EmptyDatabase: true}, nil
	}

	// 顺序与 db.Open 一致：先补 playback_states.metadata，再算全量差异
	// 反过来的话旧库会把它当成又一处新列
	if err := EnsurePlaybackMetadata(conn); err != nil {
		return nil, err
	}

	plan, err := PlanUpgrade(conn)
	if err != nil {
		return nil, err
	}
	if plan.Empty() {
		return &AutoMigrateResult{Plan: plan}, nil
	}

	backup := autoBackupPath(path)
	if _, err := UpgradeSchema(ctx, conn, backup); err != nil {
		// 桌面壳与 dev server 可能同时拉起后端，后到的进程会在 ADD COLUMN 上撞
		// duplicate column name；重算差异为空即说明别人刚做完，本次按成功处理
		if again, planErr := PlanUpgrade(conn); planErr == nil && again.Empty() {
			pruneAutoBackups(path)
			return &AutoMigrateResult{Plan: plan, BackupPath: backup}, nil
		}
		return nil, err
	}

	pruneAutoBackups(path)
	return &AutoMigrateResult{Plan: plan, BackupPath: backup}, nil
}

// autoBackupPath 生成自动备份路径，与手工备份同规则并加 -auto 后缀
func autoBackupPath(path string) string {
	return path + ".bak-" + time.Now().Format("20060102-150405") + "-auto"
}

// pruneAutoBackups 只保留最近 keepAutoBackups 份自动备份
//
// 文件名的 20060102-150405 字典序即时间序，按名排序即可，不必读文件时间
// 只在迁移成功后清理，失败时这份备份是回滚用的
func pruneAutoBackups(path string) {
	pattern := filepath.Join(filepath.Dir(path), filepath.Base(path)+".bak-*-auto")
	matches, err := filepath.Glob(pattern)
	if err != nil || len(matches) <= keepAutoBackups {
		return
	}
	sort.Sort(sort.Reverse(sort.StringSlice(matches)))
	for _, old := range matches[keepAutoBackups:] {
		// 删除失败不影响启动
		if err := os.Remove(old); err != nil && !errors.Is(err, os.ErrNotExist) {
			continue
		}
	}
}
