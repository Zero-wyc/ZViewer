package bilibili

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
)

// ErrNoCredential 表示该用户尚未绑定 B站 账号
var ErrNoCredential = errors.New("未找到 B站 凭证")

// Credential 是用户已保存的 B站 登录信息
type Credential struct {
	Cookie       string
	RefreshToken string
}

// CredentialStore 读写 bilibili_credential 表
//
// cookie 列存的是 base64，不是加密；换成 AES 等算法会让已存数据读不回来
type CredentialStore struct {
	conn *sql.DB
}

// NewCredentialStore 构造凭证仓库
func NewCredentialStore(conn *sql.DB) *CredentialStore {
	return &CredentialStore{conn: conn}
}

// Get 读取用户凭证，未绑定时返回 ErrNoCredential
func (s *CredentialStore) Get(ctx context.Context, userID string) (*Credential, error) {
	var cookie string
	var refreshToken sql.NullString
	err := s.conn.QueryRowContext(ctx,
		`SELECT "cookie", "refreshToken" FROM "bilibili_credential" WHERE "userId" = ? LIMIT 1`,
		userID,
	).Scan(&cookie, &refreshToken)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNoCredential
	}
	if err != nil {
		return nil, fmt.Errorf("读取 B站 凭证失败: %w", err)
	}
	cred := &Credential{Cookie: decodeBase64(cookie)}
	if refreshToken.Valid && refreshToken.String != "" {
		cred.RefreshToken = decodeBase64(refreshToken.String)
	}
	return cred, nil
}

// GetCookie 是 Get 的便捷封装，未绑定或读取失败都返回空串
//
// 解析流程把无 Cookie 当匿名态，读库失败不应让整体解析失败
func (s *CredentialStore) GetCookie(ctx context.Context, userID string) string {
	if userID == "" {
		return ""
	}
	cred, err := s.Get(ctx, userID)
	if err != nil || cred == nil {
		return ""
	}
	return cred.Cookie
}

func decodeBase64(s string) string {
	decoded, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return s
	}
	return string(decoded)
}

// encodeBase64 按标准 base64 编码 cookie 后入库
//
// 不是加密，只是避免明文直接可读；改动会让已存数据读不回来
func encodeBase64(s string) string {
	return base64.StdEncoding.EncodeToString([]byte(s))
}

// Save 写入或更新用户凭证
//
// userId 列是 varchar，用字符串写入才能命中与已有数据相同的索引
func (s *CredentialStore) Save(ctx context.Context, userID, cookie, refreshToken string) error {
	encodedCookie := encodeBase64(cookie)
	var encodedRefresh any
	if refreshToken != "" {
		encodedRefresh = encodeBase64(refreshToken)
	}

	res, err := s.conn.ExecContext(ctx,
		`UPDATE "bilibili_credential"
		    SET "cookie" = ?, "refreshToken" = ?, "updatedAt" = datetime('now')
		  WHERE "userId" = ?`,
		encodedCookie, encodedRefresh, userID,
	)
	if err != nil {
		return fmt.Errorf("更新 B站 凭证失败: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("更新 B站 凭证失败: %w", err)
	}
	if affected > 0 {
		return nil
	}

	_, err = s.conn.ExecContext(ctx,
		`INSERT INTO "bilibili_credential" ("userId", "cookie", "refreshToken", "createdAt", "updatedAt")
		 VALUES (?, ?, ?, datetime('now'), datetime('now'))`,
		userID, encodedCookie, encodedRefresh,
	)
	if err != nil {
		return fmt.Errorf("写入 B站 凭证失败: %w", err)
	}
	return nil
}

// Clear 删除用户凭证
func (s *CredentialStore) Clear(ctx context.Context, userID string) error {
	if _, err := s.conn.ExecContext(ctx,
		`DELETE FROM "bilibili_credential" WHERE "userId" = ?`, userID,
	); err != nil {
		return fmt.Errorf("清除 B站 凭证失败: %w", err)
	}
	return nil
}
