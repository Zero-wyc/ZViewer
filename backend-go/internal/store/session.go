package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ErrSessionConflict 表示插入或复用会话违反了活跃会话唯一约束。
var ErrSessionConflict = errors.New("会话冲突")

// ErrSessionRoomClosed 表示目标房间不存在或不是 active。
var ErrSessionRoomClosed = errors.New("房间不可用")

// ErrSessionRoomFull 表示房间活跃观众已达上限。
var ErrSessionRoomFull = errors.New("房间观看人数已达上限")

// Session 角色取值
const (
	SessionRoleSharer = "sharer"
	SessionRoleViewer = "viewer"
)

// Session 对应 "session" 表：一条 socket 在某个房间里的在场记录
//
// 这张表是房间准入的唯一事实源：REST、媒体请求、socket 权限都靠 endedAt IS NULL 判断在场
// 不要把在场状态另存一份内存表，重启后房主/观众会被当成不在场
type Session struct {
	ID        int64
	RoomID    string
	SocketID  string
	Role      string
	UserID    *int64
	GuestID   *string
	StartedAt time.Time
	EndedAt   *time.Time
}

// Sessions 提供 session 表读写
type Sessions struct {
	conn *sql.DB
}

// NewSessions 构造 session 仓库
func NewSessions(conn *sql.DB) *Sessions { return &Sessions{conn: conn} }

const sessionColumns = `"id", "roomId", "socketId", "role", "userId", "guestId", "startedAt", "endedAt"`

// Create 插入一条在场记录并回填 ID 与 StartedAt
//
// startedAt 显式写入带毫秒的 UTC 串：DEFAULT datetime('now') 只到秒，
// 而 getRecentSharer 依赖 startedAt 排序，秒级精度下同秒创建的两条记录顺序不稳定
func (s *Sessions) Create(ctx context.Context, sess *Session) error {
	now := time.Now()
	if sess.StartedAt.IsZero() {
		sess.StartedAt = now
	}
	res, err := s.conn.ExecContext(ctx, `
		INSERT INTO "session" ("roomId", "socketId", "role", "userId", "guestId", "startedAt", "endedAt")
		VALUES (?, ?, ?, ?, ?, ?, NULL)
	`, sess.RoomID, sess.SocketID, sess.Role, nullableInt64(sess.UserID), nullableStringPtr(sess.GuestID),
		FormatSQLiteTime(sess.StartedAt))
	if err != nil {
		if isUniqueViolation(err) {
			return fmt.Errorf("%w: %v", ErrSessionConflict, err)
		}
		return fmt.Errorf("创建会话失败: %w", err)
	}
	id, err := res.LastInsertId()
	if err == nil {
		sess.ID = id
	}
	return nil
}

// FindActiveBySocket 查该 socket 当前的活跃会话（跨房间，最多一条）
func (s *Sessions) FindActiveBySocket(ctx context.Context, socketID string) (*Session, error) {
	return s.queryOne(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "socketId" = ? AND "endedAt" IS NULL
		ORDER BY "id" DESC
		LIMIT 1
	`, socketID)
}

// FindActiveByRoomRole 查房间内某角色的活跃会话（sharer 至多一条）
func (s *Sessions) FindActiveByRoomRole(ctx context.Context, roomID, role string) (*Session, error) {
	return s.queryOne(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "roomId" = ? AND "role" = ? AND "endedAt" IS NULL
		LIMIT 1
	`, roomID, role)
}

// FindActiveByRoomSocket 查该房间内该 socket 的活跃会话
func (s *Sessions) FindActiveByRoomSocket(ctx context.Context, roomID, socketID string) (*Session, error) {
	return s.queryOne(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "roomId" = ? AND "socketId" = ? AND "endedAt" IS NULL
		LIMIT 1
	`, roomID, socketID)
}

// FindActiveByRoomUser 查同一用户在同一房间的活跃会话
//
// 游客（userID<=0）直接返回 nil：所有游客共享 userId=0，按它查会让不同游客互相顶替
func (s *Sessions) FindActiveByRoomUser(ctx context.Context, roomID string, userID int64) (*Session, error) {
	if userID <= 0 {
		return nil, nil
	}
	return s.queryOne(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "roomId" = ? AND "userId" = ? AND "endedAt" IS NULL
		LIMIT 1
	`, roomID, userID)
}

// ListActiveByRoomRole 列出房间内某角色的全部活跃会话
func (s *Sessions) ListActiveByRoomRole(ctx context.Context, roomID, role string) ([]*Session, error) {
	rows, err := s.conn.QueryContext(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "roomId" = ? AND "role" = ? AND "endedAt" IS NULL
	`, roomID, role)
	if err != nil {
		return nil, fmt.Errorf("查询会话列表失败: %w", err)
	}
	defer rows.Close()

	var list []*Session
	for rows.Next() {
		sess, err := scanSession(rows)
		if err != nil {
			return nil, fmt.Errorf("读取会话行失败: %w", err)
		}
		list = append(list, sess)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历会话列表失败: %w", err)
	}
	return list, nil
}

// ListActiveByRooms 批量列出若干房间的活跃会话（房间列表一次查完）
func (s *Sessions) ListActiveByRooms(ctx context.Context, roomIDs []string) ([]*Session, error) {
	if len(roomIDs) == 0 {
		return nil, nil
	}
	placeholders := make([]byte, 0, len(roomIDs)*2)
	args := make([]any, 0, len(roomIDs))
	for i, id := range roomIDs {
		if i > 0 {
			placeholders = append(placeholders, ',')
		}
		placeholders = append(placeholders, '?')
		args = append(args, id)
	}
	rows, err := s.conn.QueryContext(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "roomId" IN (`+string(placeholders)+`) AND "endedAt" IS NULL
	`, args...)
	if err != nil {
		return nil, fmt.Errorf("查询会话列表失败: %w", err)
	}
	defer rows.Close()

	var list []*Session
	for rows.Next() {
		sess, err := scanSession(rows)
		if err != nil {
			return nil, fmt.Errorf("读取会话行失败: %w", err)
		}
		list = append(list, sess)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("遍历会话列表失败: %w", err)
	}
	return list, nil
}

// FindActiveRole 返回某身份在该房间的活跃角色，房主优先于观众，都不在场时返回空串
//
// 登录用户按 userId、游客按 guestId 区分，否则同房间的两个游客会互相顶替
// 多端同时在场时取权限更高的角色：共享信令要按房主发凭证，不能因另开观众页而降级
func (s *Sessions) FindActiveRole(ctx context.Context, roomID string, userID int64, guestID string) (string, error) {
	var column string
	var value any
	switch {
	case userID > 0:
		column, value = `"userId"`, userID
	case guestID != "":
		column, value = `"guestId"`, guestID
	default:
		return "", nil
	}
	var role string
	err := s.conn.QueryRowContext(ctx, `
		SELECT "role" FROM "session"
		WHERE "roomId" = ? AND `+column+` = ? AND "endedAt" IS NULL
		ORDER BY CASE "role" WHEN 'sharer' THEN 0 ELSE 1 END
		LIMIT 1
	`, roomID, value).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("查询房间角色失败: %w", err)
	}
	return role, nil
}

// EndActiveBySocket 在一个事务里结束该 socket 的全部活跃会话并返回被结束的行。
//
// 返回具体会话而不是只返回行数：调用方需要按房间逐个广播 viewer-left、
// 清理房主状态与游客房管，只返回一个 LIMIT 1 的会话会让其他房间留下幽灵成员。
func (s *Sessions) EndActiveBySocket(ctx context.Context, socketID string) ([]*Session, error) {
	tx, err := s.conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("开启结束会话事务失败: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "socketId" = ? AND "endedAt" IS NULL
		ORDER BY "id" ASC
	`, socketID)
	if err != nil {
		return nil, fmt.Errorf("查询会话失败: %w", err)
	}
	var ended []*Session
	for rows.Next() {
		sess, scanErr := scanSession(rows)
		if scanErr != nil {
			rows.Close()
			return nil, fmt.Errorf("读取会话行失败: %w", scanErr)
		}
		ended = append(ended, sess)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("遍历会话失败: %w", err)
	}
	rows.Close()
	if len(ended) == 0 {
		if err := tx.Commit(); err != nil {
			return nil, fmt.Errorf("提交结束会话事务失败: %w", err)
		}
		return nil, nil
	}

	now := time.Now()
	if _, err := tx.ExecContext(ctx, `
		UPDATE "session" SET "endedAt" = ?
		WHERE "socketId" = ? AND "endedAt" IS NULL
	`, FormatSQLiteTime(now), socketID); err != nil {
		return nil, fmt.Errorf("结束会话失败: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("提交结束会话事务失败: %w", err)
	}
	for _, sess := range ended {
		t := now
		sess.EndedAt = &t
	}
	return ended, nil
}

// EndBySocket 结束该 socket 的所有活跃会话，返回受影响行数
func (s *Sessions) EndBySocket(ctx context.Context, socketID string) (int64, error) {
	ended, err := s.EndActiveBySocket(ctx, socketID)
	if err != nil {
		return 0, err
	}
	return int64(len(ended)), nil
}

// AdmitViewerParams 是一次观众准入所需的字段；房间状态与人数上限在事务内读取。
type AdmitViewerParams struct {
	RoomID   string
	SocketID string
	UserID   *int64
	GuestID  *string
}

// AdmitViewer 在事务内完成“房间可进 + 人数未满 + 插入会话”。
//
// 进程内的成员迁移锁负责广播顺序，这里的事务与唯一索引负责跨进程与异常并发下的最终一致性。
func (s *Sessions) AdmitViewer(ctx context.Context, p AdmitViewerParams) (*Session, error) {
	tx, err := s.conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("开启准入事务失败: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var status string
	var maxViewers int64
	err = tx.QueryRowContext(ctx, `
		SELECT "status", "maxViewers" FROM "room" WHERE "roomId" = ?
	`, p.RoomID).Scan(&status, &maxViewers)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrSessionRoomClosed
	}
	if err != nil {
		return nil, fmt.Errorf("读取房间失败: %w", err)
	}
	if status != "active" {
		return nil, ErrSessionRoomClosed
	}

	var count int64
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM "session"
		WHERE "roomId" = ? AND "role" = ? AND "endedAt" IS NULL
	`, p.RoomID, SessionRoleViewer).Scan(&count); err != nil {
		return nil, fmt.Errorf("统计在线观众失败: %w", err)
	}
	if count >= maxViewers {
		return nil, ErrSessionRoomFull
	}

	now := time.Now()
	guestID := p.GuestID
	if p.UserID != nil && *p.UserID != 0 {
		guestID = nil
	}
	res, err := tx.ExecContext(ctx, `
		INSERT INTO "session" ("roomId", "socketId", "role", "userId", "guestId", "startedAt", "endedAt")
		VALUES (?, ?, ?, ?, ?, ?, NULL)
	`, p.RoomID, p.SocketID, SessionRoleViewer, nullableInt64(p.UserID), nullableStringPtr(guestID),
		FormatSQLiteTime(now))
	if err != nil {
		if isUniqueViolation(err) {
			return nil, fmt.Errorf("%w: %v", ErrSessionConflict, err)
		}
		return nil, fmt.Errorf("创建会话失败: %w", err)
	}
	id, _ := res.LastInsertId()
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("提交准入事务失败: %w", err)
	}
	sess := &Session{
		ID: id, RoomID: p.RoomID, SocketID: p.SocketID, Role: SessionRoleViewer,
		UserID: p.UserID, StartedAt: now,
	}
	if guestID != nil {
		g := *guestID
		sess.GuestID = &g
	}
	return sess, nil
}

// EndByID 结束指定会话（房主新建房间时收尾旧房间的 sharer 会话）
func (s *Sessions) EndByID(ctx context.Context, id int64) error {
	_, err := s.conn.ExecContext(ctx,
		`UPDATE "session" SET "endedAt" = ? WHERE "id" = ? AND "endedAt" IS NULL`,
		FormatSQLiteTime(time.Now()), id)
	if err != nil {
		return fmt.Errorf("结束会话失败: %w", err)
	}
	return nil
}

// EndByRoom 结束房间内所有活跃会话（关闭房间时用）
func (s *Sessions) EndByRoom(ctx context.Context, roomID string) (int64, error) {
	res, err := s.conn.ExecContext(ctx, `
		UPDATE "session" SET "endedAt" = ?
		WHERE "roomId" = ? AND "endedAt" IS NULL
	`, FormatSQLiteTime(time.Now()), roomID)
	if err != nil {
		return 0, fmt.Errorf("结束房间会话失败: %w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// EndAllActive 结束库里所有还挂着的会话，返回受影响行数
//
// 只在进程启动、确认端口能绑之后调用一次：socket 会话全部属于上一个进程，
// endedAt 仍为 NULL 的残留会永久占着在线人数，观众进房就撞上人数上限
// OBS 推流靠 streamKey 与推流探测器，不依赖 socket 会话
func (s *Sessions) EndAllActive(ctx context.Context) (int64, error) {
	res, err := s.conn.ExecContext(ctx, `
		UPDATE "session" SET "endedAt" = ?
		WHERE "endedAt" IS NULL
	`, FormatSQLiteTime(time.Now()))
	if err != nil {
		return 0, fmt.Errorf("清理残留会话失败: %w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// UpdateReuse 复用一条已有会话：改 socketId / userId，并清空 endedAt
//
// 房主重连走这条路径，否则一个房间会攒下一串已结束的 sharer 记录，
// getRecentSharer 的「最近一条」语义随之漂移
func (s *Sessions) UpdateReuse(ctx context.Context, id, userID int64, socketID string) error {
	_, err := s.conn.ExecContext(ctx, `
		UPDATE "session" SET "socketId" = ?, "userId" = ?, "endedAt" = NULL
		WHERE "id" = ?
	`, socketID, userID, id)
	if err != nil {
		if isUniqueViolation(err) {
			return fmt.Errorf("%w: %v", ErrSessionConflict, err)
		}
		return fmt.Errorf("复用会话失败: %w", err)
	}
	return nil
}

// FindLatestByRoomRole 查房间内该角色最近创建的一条会话（含已结束的）
func (s *Sessions) FindLatestByRoomRole(ctx context.Context, roomID, role string) (*Session, error) {
	return s.queryOne(ctx, `
		SELECT `+sessionColumns+` FROM "session"
		WHERE "roomId" = ? AND "role" = ?
		ORDER BY "startedAt" DESC, "id" DESC
		LIMIT 1
	`, roomID, role)
}

// SetRole 修改活跃会话角色（转交房主用）
func (s *Sessions) SetRole(ctx context.Context, socketID, role string) (int64, error) {
	// 只改仍活跃的会话：历史记录的角色不能被后续转交改写
	res, err := s.conn.ExecContext(ctx, `
		UPDATE "session" SET "role" = ? WHERE "socketId" = ? AND "endedAt" IS NULL
	`, role, socketID)
	if err != nil {
		return 0, fmt.Errorf("修改会话角色失败: %w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

func (s *Sessions) queryOne(ctx context.Context, query string, args ...any) (*Session, error) {
	row := s.conn.QueryRowContext(ctx, query, args...)
	sess, err := scanSession(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取会话失败: %w", err)
	}
	return sess, nil
}

func scanSession(row rowScanner) (*Session, error) {
	var (
		sess    Session
		userID  sql.NullInt64
		guestID sql.NullString
		started sql.NullString
		ended   sql.NullString
	)
	if err := row.Scan(&sess.ID, &sess.RoomID, &sess.SocketID, &sess.Role,
		&userID, &guestID, &started, &ended); err != nil {
		return nil, err
	}
	if userID.Valid {
		v := userID.Int64
		sess.UserID = &v
	}
	sess.GuestID = nullString(guestID)
	sess.StartedAt = parseTimeOrZero(started)
	if ended.Valid && ended.String != "" {
		t := parseTimeOrZero(ended)
		sess.EndedAt = &t
	}
	return &sess, nil
}

func isUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "unique constraint") || strings.Contains(text, "constraint failed")
}
