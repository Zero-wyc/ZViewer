// Package store 是对既有 SQLite 表的读写层
//
// SQL 按 TypeORM 生成的列名书写（camelCase，需双引号包裹），
// 时间列按 UTC 的 'YYYY-MM-DD HH:MM:SS' 解析
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ErrUserNotFound 表示用户不存在
var ErrUserNotFound = errors.New("用户不存在")

// User 对应 "user" 表
type User struct {
	ID                 int64
	Username           string
	PasswordHash       string
	Role               string
	Status             string
	Avatar             *string
	TokenInvalidBefore *time.Time
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// Users 提供用户表查询
type Users struct {
	conn *sql.DB
}

// NewUsers 构造用户仓库
func NewUsers(conn *sql.DB) *Users { return &Users{conn: conn} }

const userColumns = `"id", "username", "passwordHash", "role", "status", "avatar", "tokenInvalidBefore", "createdAt", "updatedAt"`

// FindByID 按主键查询用户
func (u *Users) FindByID(ctx context.Context, id int64) (*User, error) {
	row := u.conn.QueryRowContext(ctx, `SELECT `+userColumns+` FROM "user" WHERE "id" = ? LIMIT 1`, id)
	return scanUser(row)
}

// FindByUsername 按用户名查询用户（用户名唯一）
func (u *Users) FindByUsername(ctx context.Context, username string) (*User, error) {
	row := u.conn.QueryRowContext(ctx, `SELECT `+userColumns+` FROM "user" WHERE "username" = ? LIMIT 1`, username)
	return scanUser(row)
}

// UsernamesByIDs 批量取「用户 ID → 用户名」映射
//
// 一起听队列要把 addedBy 解析成用户名再广播；不存在的 ID 直接缺席，调用方取「用户#<id>」
func (u *Users) UsernamesByIDs(ctx context.Context, ids []int64) (map[int64]string, error) {
	out := make(map[int64]string, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?"
		args[i] = id
	}
	rows, err := u.conn.QueryContext(ctx,
		`SELECT "id", "username" FROM "user" WHERE "id" IN (`+strings.Join(placeholders, ",")+`)`,
		args...)
	if err != nil {
		return nil, fmt.Errorf("查询用户名失败: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, fmt.Errorf("查询用户名失败: %w", err)
		}
		out[id] = name
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("查询用户名失败: %w", err)
	}
	return out, nil
}

// ListAll 返回全部用户，按创建时间倒序，供管理端使用
//
// 刻意不加 `id DESC` tiebreaker：与既有 SQL 保持一致，同秒注册的用户顺序才不会反过来
func (u *Users) ListAll(ctx context.Context) ([]*User, error) {
	rows, err := u.conn.QueryContext(ctx,
		`SELECT `+userColumns+` FROM "user" ORDER BY "createdAt" DESC`)
	if err != nil {
		return nil, fmt.Errorf("查询用户列表失败: %w", err)
	}
	defer rows.Close()

	list := make([]*User, 0, 32)
	for rows.Next() {
		user, err := scanUser(rows)
		if err != nil {
			return nil, fmt.Errorf("读取用户行失败: %w", err)
		}
		list = append(list, user)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历用户列表失败: %w", err)
	}
	return list, nil
}

// UpdateRole 修改用户角色
func (u *Users) UpdateRole(ctx context.Context, id int64, role string) error {
	res, err := u.conn.ExecContext(ctx,
		`UPDATE "user" SET "role" = ?, `+touchUpdatedAt+` WHERE "id" = ?`,
		role, FormatSQLiteTime(time.Now()), id,
	)
	return ensureAffected(res, err, "修改用户角色失败")
}

// Approve 审核通过用户：status 置 active，guest 顺带提升为 user
//
// 不吊销令牌：被批准的访客连的正是「等审核」那条会话，吊销会让它立刻掉线
func (u *Users) Approve(ctx context.Context, id int64) error {
	res, err := u.conn.ExecContext(ctx, `
		UPDATE "user" SET
			"status" = 'active',
			"role" = CASE WHEN "role" = 'guest' THEN 'user' ELSE "role" END,
			`+touchUpdatedAt+`
		WHERE "id" = ?`, FormatSQLiteTime(time.Now()), id)
	return ensureAffected(res, err, "审核用户失败")
}

// Delete 物理删除用户
func (u *Users) Delete(ctx context.Context, id int64) error {
	res, err := u.conn.ExecContext(ctx, `DELETE FROM "user" WHERE "id" = ?`, id)
	return ensureAffected(res, err, "删除用户失败")
}

// Count 返回用户总数（用于判断是否需要初始化 root 账号）
func (u *Users) Count(ctx context.Context) (int64, error) {
	var n int64
	err := u.conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM "user"`).Scan(&n)
	return n, err
}

// Create 新增用户并返回落库后的完整记录
//
// createdAt / updatedAt 交给表默认值 datetime('now')，避免两侧时间格式分叉
func (u *Users) Create(ctx context.Context, username, passwordHash, role, status string) (*User, error) {
	res, err := u.conn.ExecContext(ctx,
		`INSERT INTO "user" ("username", "passwordHash", "role", "status") VALUES (?, ?, ?, ?)`,
		username, passwordHash, role, status,
	)
	if err != nil {
		return nil, fmt.Errorf("创建用户失败: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return nil, fmt.Errorf("创建用户失败: %w", err)
	}
	return u.FindByID(ctx, id)
}

// 所有写入都显式更新 "updatedAt"：表上只有 DEFAULT datetime('now')，
// 没有 ON UPDATE 触发器，不写就永远停在创建时间
const touchUpdatedAt = `"updatedAt" = ?`

// UpdatePassword 更新密码哈希
func (u *Users) UpdatePassword(ctx context.Context, id int64, hash string) error {
	res, err := u.conn.ExecContext(ctx,
		`UPDATE "user" SET "passwordHash" = ?, `+touchUpdatedAt+` WHERE "id" = ?`,
		hash, FormatSQLiteTime(time.Now()), id,
	)
	return ensureAffected(res, err, "修改密码失败")
}

// UpdateUsername 更新用户名，返回落库后的完整记录
//
// 唯一约束由数据库保证：并发撞车时把冲突原样上抛，由 API 层翻译成 409
func (u *Users) UpdateUsername(ctx context.Context, id int64, username string) (*User, error) {
	res, err := u.conn.ExecContext(ctx,
		`UPDATE "user" SET "username" = ?, `+touchUpdatedAt+` WHERE "id" = ?`,
		username, FormatSQLiteTime(time.Now()), id,
	)
	if err := ensureAffected(res, err, "修改用户名失败"); err != nil {
		return nil, err
	}
	return u.FindByID(ctx, id)
}

// UpdateAvatar 更新头像 URL；avatar 传 nil 表示恢复默认头像
func (u *Users) UpdateAvatar(ctx context.Context, id int64, avatar *string) (*User, error) {
	res, err := u.conn.ExecContext(ctx,
		`UPDATE "user" SET "avatar" = ?, `+touchUpdatedAt+` WHERE "id" = ?`,
		nullableStringPtr(avatar), FormatSQLiteTime(time.Now()), id,
	)
	if err := ensureAffected(res, err, "更新头像失败"); err != nil {
		return nil, err
	}
	return u.FindByID(ctx, id)
}

// InvalidateTokens 使该用户此刻之前签发的所有令牌失效（含 refresh）
//
// 必须在密码落库之后调用：先吊销再写密码会留出旧 token 仍有效的窗口
func (u *Users) InvalidateTokens(ctx context.Context, id int64) error {
	now := FormatRevocationTime(time.Now())
	res, err := u.conn.ExecContext(ctx,
		`UPDATE "user" SET "tokenInvalidBefore" = ?, `+touchUpdatedAt+` WHERE "id" = ?`,
		now, FormatSQLiteTime(time.Now()), id,
	)
	return ensureAffected(res, err, "吊销用户令牌失败")
}

// FormatRevocationTime 序列化 tokenInvalidBefore，带显式时区（Z）
//
// 这是唯一必须带时区的一列：无时区的 "YYYY-MM-DD HH:mm:ss" 会被 new Date(str)
// 两端读法分叉成「Go 能拒、旧版不能拒」
// 写成 ISO 串后 new Date() 与 Go 的 RFC3339 解析得到同一时刻
func FormatRevocationTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z07:00")
}

// ensureAffected 统一处理「没更新到任何行」的情况
func ensureAffected(res sql.Result, err error, action string) error {
	if err != nil {
		return fmt.Errorf("%s: %w", action, err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil // 驱动不支持时不必失败
	}
	if n == 0 {
		return ErrUserNotFound
	}
	return nil
}

func nullableStringPtr(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}

func scanUser(row rowScanner) (*User, error) {
	var (
		user      User
		avatar    sql.NullString
		invalid   sql.NullString
		createdAt string
		updatedAt string
	)
	err := row.Scan(
		&user.ID, &user.Username, &user.PasswordHash, &user.Role, &user.Status,
		&avatar, &invalid, &createdAt, &updatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrUserNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("读取用户失败: %w", err)
	}
	if avatar.Valid {
		v := avatar.String
		user.Avatar = &v
	}
	if invalid.Valid && invalid.String != "" {
		if t, ok := parseSQLiteTime(invalid.String); ok {
			user.TokenInvalidBefore = &t
		}
	}
	user.CreatedAt, _ = parseSQLiteTime(createdAt)
	user.UpdatedAt, _ = parseSQLiteTime(updatedAt)
	return &user, nil
}

// sqliteTimeLayouts 覆盖 datetime('now')（UTC、无时区标记）与 RFC3339 两类来源
var sqliteTimeLayouts = []string{
	"2006-01-02 15:04:05",
	"2006-01-02 15:04:05.999999999",
	time.RFC3339Nano,
	"2006-01-02T15:04:05",
}

// parseSQLiteTime 解析 SQLite 时间字符串，统一按 UTC 理解
func parseSQLiteTime(raw string) (time.Time, bool) {
	if raw == "" {
		return time.Time{}, false
	}
	for _, layout := range sqliteTimeLayouts {
		if t, err := time.ParseInLocation(layout, raw, time.UTC); err == nil {
			return t.UTC(), true
		}
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

// FormatSQLiteTime 按 'YYYY-MM-DD HH:mm:ss.SSS' 序列化时间（UTC）
//
// 毫秒精度不能省：tokenInvalidBefore 与 JWT 的 issuedAtMs 比较「签发时间 <= 吊销时间」，
// 截到秒会让同一秒内签发的令牌在改密后依旧有效
func FormatSQLiteTime(t time.Time) string {
	return t.UTC().Format("2006-01-02 15:04:05.000")
}
