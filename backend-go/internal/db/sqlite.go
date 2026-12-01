// Package db 打开既有 SQLite 数据库并提供连接池
//
// 表结构与列名全部沿用 TypeORM 生成物，唯一事实源是 schema.sql
// Open 只校验不改结构，缺表缺列一律拒绝启动；补结构只走 --init-db、--upgrade-db
// 与启动期的 AutoMigrate 三条显式路径
package db

import (
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite" // 纯 Go 驱动，无 CGO，交叉编译友好
)

// ErrNotExist 表示库文件还不存在（首次启动）
//
// 调用方用 errors.Is 区分「库没有」和「库坏了」：前者可自动初始化，后者必须报错退出
var ErrNotExist = errors.New("数据库不存在")

// Open 打开数据库并校验 schema
func Open(path string, wal bool) (*sql.DB, error) {
	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: %s", ErrNotExist, path)
		}
		return nil, fmt.Errorf("数据库不可访问: %s: %w", path, err)
	}

	conn, err := sql.Open("sqlite", buildDSN(path, wal))
	if err != nil {
		return nil, fmt.Errorf("打开数据库失败: %w", err)
	}
	applyPool(conn)

	if err := conn.Ping(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("数据库连通性检查失败: %w", err)
	}
	// 顺序不能换：先补 playback_states.metadata 让 4.8.0 的库无感升级，再按 schema.sql 校验
	// 4.6/4.7 的库会被 VerifySchema 拦下并提示 --upgrade-db；表不存在时 EnsurePlaybackMetadata 自行跳过
	if err := EnsurePlaybackMetadata(conn); err != nil {
		conn.Close()
		return nil, err
	}
	if err := VerifySchema(conn); err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

// OpenForInit 打开（不存在则创建）库文件，不做 schema 校验
//
// 只给 --init-db 与 AutoMigrate 用：那时库里可能还没有表，走不通 Open 的强校验
func OpenForInit(path string, wal bool) (*sql.DB, error) {
	conn, err := sql.Open("sqlite", buildDSN(path, wal))
	if err != nil {
		return nil, fmt.Errorf("打开数据库失败: %w", err)
	}
	applyPool(conn)
	if err := conn.Ping(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("数据库连通性检查失败: %w", err)
	}
	return conn, nil
}

// applyPool 统一连接池参数
func applyPool(conn *sql.DB) {
	// 单进程 + 短事务，2 条连接足够（一读一写）；SQLite 并发写仍需串行化，池大反而容易自锁
	conn.SetMaxOpenConns(2)
	conn.SetMaxIdleConns(2)
}

func buildDSN(path string, wal bool) string {
	// 必须设，否则迁移期别的进程持写锁时接口会随机拿到 SQLITE_BUSY 变成 500
	pragmas := []string{
		"_pragma=busy_timeout(5000)",
		"_pragma=foreign_keys(ON)",
		"_pragma=synchronous(NORMAL)",
	}
	if wal {
		// WAL 会改写库文件头的 journal 模式并生成 -wal/-shm 旁文件，属持久化变更，只随 SQLITE_WAL=1 开启
		pragmas = append(pragmas, "_pragma=journal_mode(WAL)")
	}
	return "file:" + url.PathEscape(absoluteSlashPath(path)) + "?" + strings.Join(pragmas, "&")
}

// absoluteSlashPath 统一为绝对路径 + 正斜杠，避免 Windows 反斜杠在 DSN 中被当作转义字符
func absoluteSlashPath(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	return filepath.ToSlash(abs)
}
