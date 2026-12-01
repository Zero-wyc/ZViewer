package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// SystemSettings 对应 "system_settings" 表（单行）
//
// 该表由 TypeORM 同步生成，Go 侧读写全部列；Save 是整行 UPDATE，
// 新增列时两边列名必须同时更新，否则新列会被覆盖回旧值
type SystemSettings struct {
	ID                      int64
	AutoDeleteInactiveRooms bool
	AutoDeleteAfterHours    int
	RoomDefaultMusicVolume  int
	// DataSourceConfig 是动漫源配置（json 列），nil 表示 DB 里是 NULL
	DataSourceConfig json.RawMessage
	RegistrationMode string
	RoomCreationMode string
	// RoomPermissionMatrix 是房间权限矩阵（json 列），nil 表示未配置
	RoomPermissionMatrix json.RawMessage
	// RoomMultiInstanceLogin 为 true 时允许同一账号多端进入同一房间，仅供测试
	// 默认 false：重复进入会被 ALREADY_IN_ROOM 挡下
	RoomMultiInstanceLogin   bool
	BetaFeaturesEnabled      bool
	DashDisabled             bool
	BilibiliDefaultParseMode string
	BilibiliPgcDefaultMode   string
	PlaysvideoEnabled        bool
	CdnAccelerate            bool
	CdnProxyURL              string
	// LivekitExternalURL 已废弃：语音改自建 SFU 后不再有外部 LiveKit 地址
	// 保留字段是因为这个结构按位置 Scan，删掉要同步改所有列顺序
	LivekitExternalURL        string
	AnnounceAutoPopupOnUpdate bool
}

// Settings 提供系统设置读写
type Settings struct {
	conn *sql.DB
}

// NewSettings 构造设置仓库
func NewSettings(conn *sql.DB) *Settings { return &Settings{conn: conn} }

const settingsColumns = `"id", "autoDeleteInactiveRooms", "autoDeleteAfterHours",
	"roomDefaultMusicVolume", "dataSourceConfig", "registrationMode", "roomCreationMode",
	"roomPermissionMatrix", "roomMultiInstanceLogin", "betaFeaturesEnabled",
	"dashDisabled", "bilibiliDefaultParseMode", "bilibiliPgcDefaultMode",
	"playsvideoEnabled", "cdnAccelerate", "cdnProxyUrl", "livekitExternalUrl",
	"announceAutoPopupOnUpdate"`

// Get 读取唯一一行设置，表为空时返回内置默认值且不落库
func (s *Settings) Get(ctx context.Context) (*SystemSettings, error) {
	row := s.conn.QueryRowContext(ctx,
		`SELECT `+settingsColumns+` FROM "system_settings" ORDER BY "id" ASC LIMIT 1`)
	cfg, err := scanSettings(row)
	if errors.Is(err, sql.ErrNoRows) {
		return defaultSettings(), nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取系统设置失败: %w", err)
	}
	return cfg, nil
}

// GetOrCreate 读取设置，表为空时按默认值插入一行
//
// 管理端 PUT 走这条路径：校验失败但已建默认行是既有行为
func (s *Settings) GetOrCreate(ctx context.Context) (*SystemSettings, error) {
	cfg, err := s.Get(ctx)
	if err != nil {
		return nil, err
	}
	if cfg.ID != 0 {
		return cfg, nil
	}
	if err := s.Save(ctx, cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

// Save 整行写入设置：ID 为 0 走 INSERT，否则整行 UPDATE
//
// 整行覆盖是有意的：调用方读到实体、改几个字段、再整行写回
func (s *Settings) Save(ctx context.Context, cfg *SystemSettings) error {
	now := FormatSQLiteTime(time.Now())
	args := []any{
		cfg.AutoDeleteInactiveRooms, cfg.AutoDeleteAfterHours, cfg.RoomDefaultMusicVolume,
		nullableRawJSON(cfg.DataSourceConfig), cfg.RegistrationMode, cfg.RoomCreationMode,
		nullableRawJSON(cfg.RoomPermissionMatrix), cfg.RoomMultiInstanceLogin, cfg.BetaFeaturesEnabled,
		cfg.DashDisabled, cfg.BilibiliDefaultParseMode, cfg.BilibiliPgcDefaultMode,
		cfg.PlaysvideoEnabled, cfg.CdnAccelerate, cfg.CdnProxyURL, cfg.LivekitExternalURL,
		cfg.AnnounceAutoPopupOnUpdate, now,
	}

	if cfg.ID > 0 {
		_, err := s.conn.ExecContext(ctx, `
			UPDATE "system_settings" SET
				"autoDeleteInactiveRooms" = ?, "autoDeleteAfterHours" = ?,
				"roomDefaultMusicVolume" = ?, "dataSourceConfig" = ?,
				"registrationMode" = ?, "roomCreationMode" = ?,
				"roomPermissionMatrix" = ?, "roomMultiInstanceLogin" = ?,
				"betaFeaturesEnabled" = ?, "dashDisabled" = ?,
				"bilibiliDefaultParseMode" = ?, "bilibiliPgcDefaultMode" = ?,
				"playsvideoEnabled" = ?, "cdnAccelerate" = ?, "cdnProxyUrl" = ?,
				"livekitExternalUrl" = ?, "announceAutoPopupOnUpdate" = ?,
				"updatedAt" = ?
			WHERE "id" = ?`, append(args, cfg.ID)...)
		if err != nil {
			return fmt.Errorf("保存系统设置失败: %w", err)
		}
		return nil
	}

	res, err := s.conn.ExecContext(ctx, `
		INSERT INTO "system_settings" (
			"autoDeleteInactiveRooms", "autoDeleteAfterHours", "roomDefaultMusicVolume",
			"dataSourceConfig", "registrationMode", "roomCreationMode",
			"roomPermissionMatrix", "roomMultiInstanceLogin", "betaFeaturesEnabled",
			"dashDisabled", "bilibiliDefaultParseMode", "bilibiliPgcDefaultMode",
			"playsvideoEnabled", "cdnAccelerate", "cdnProxyUrl", "livekitExternalUrl",
			"announceAutoPopupOnUpdate", "updatedAt"
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, args...)
	if err != nil {
		return fmt.Errorf("创建系统设置失败: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return fmt.Errorf("读取系统设置主键失败: %w", err)
	}
	cfg.ID = id
	return nil
}

// nullableRawJSON 把空 JSON 写成 NULL：零值与空串都收敛为 NULL
func nullableRawJSON(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	return string(raw)
}

// defaultSettings 与表列默认值保持一致
func defaultSettings() *SystemSettings {
	return &SystemSettings{
		AutoDeleteInactiveRooms:   true,
		AutoDeleteAfterHours:      24,
		RoomDefaultMusicVolume:    50,
		RegistrationMode:          "approval",
		RoomCreationMode:          "admin-only",
		BetaFeaturesEnabled:       false,
		DashDisabled:              false,
		BilibiliDefaultParseMode:  "mp4",
		BilibiliPgcDefaultMode:    "mp4",
		PlaysvideoEnabled:         true,
		CdnAccelerate:             false,
		CdnProxyURL:               "https://gh-proxy.com",
		LivekitExternalURL:        "",
		AnnounceAutoPopupOnUpdate: true,
	}
}

func scanSettings(row rowScanner) (*SystemSettings, error) {
	var (
		cfg     SystemSettings
		dataSrc sql.NullString
		matrix  sql.NullString
	)
	if err := row.Scan(
		&cfg.ID, &cfg.AutoDeleteInactiveRooms, &cfg.AutoDeleteAfterHours,
		&cfg.RoomDefaultMusicVolume, &dataSrc, &cfg.RegistrationMode, &cfg.RoomCreationMode,
		&matrix, &cfg.RoomMultiInstanceLogin, &cfg.BetaFeaturesEnabled, &cfg.DashDisabled,
		&cfg.BilibiliDefaultParseMode, &cfg.BilibiliPgcDefaultMode,
		&cfg.PlaysvideoEnabled, &cfg.CdnAccelerate, &cfg.CdnProxyURL, &cfg.LivekitExternalURL,
		&cfg.AnnounceAutoPopupOnUpdate,
	); err != nil {
		return nil, err
	}
	if dataSrc.Valid && dataSrc.String != "" {
		cfg.DataSourceConfig = json.RawMessage(dataSrc.String)
	}
	if matrix.Valid && matrix.String != "" {
		cfg.RoomPermissionMatrix = json.RawMessage(matrix.String)
	}
	return &cfg, nil
}
