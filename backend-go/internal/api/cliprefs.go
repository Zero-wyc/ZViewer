package api

// 「允许 CLI 使用房主 B站 身份解析」的开关，落在 <config>/cli-prefs.json
//
// 不写进 system_settings：该表是整行表，加列会让存量库的 SELECT 失败；
// config/ 在自动更新时会被备份还原，不会丢

import (
	"encoding/json"
	"os"
	"path/filepath"
)

const cliPrefsFileName = "cli-prefs.json"

// cliPrefs 用指针区分字段缺失，缺失时按开启处理
type cliPrefs struct {
	AllowHostResolveForCli *bool `json:"allowHostResolveForCli"`
}

// CLIPrefs 是解析后的偏好，带默认值
type CLIPrefs struct {
	// AllowHostResolveForCli 为 true 时 CLI 观众可用房主的 B站 身份解析直链，自己不必登录 B站
	AllowHostResolveForCli bool
}

func cliPrefsPath(configDir string) string {
	return filepath.Join(configDir, cliPrefsFileName)
}

// readCLIPrefs 读取偏好，文件缺失或格式不对时按开启处理
func readCLIPrefs(configDir string) CLIPrefs {
	prefs := CLIPrefs{AllowHostResolveForCli: true}
	raw, err := os.ReadFile(cliPrefsPath(configDir))
	if err != nil {
		return prefs
	}
	var stored cliPrefs
	if err := json.Unmarshal(raw, &stored); err != nil {
		return prefs
	}
	if stored.AllowHostResolveForCli != nil {
		prefs.AllowHostResolveForCli = *stored.AllowHostResolveForCli
	}
	return prefs
}

// writeCLIPrefs 原子写入，先写 .tmp 再 rename
func writeCLIPrefs(configDir string, prefs CLIPrefs) error {
	path := cliPrefsPath(configDir)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	stored := cliPrefs{AllowHostResolveForCli: &prefs.AllowHostResolveForCli}
	raw, err := json.MarshalIndent(stored, "", "  ")
	if err != nil {
		return err
	}
	temp := path + ".tmp"
	if err := os.WriteFile(temp, append(raw, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(temp, path)
}

// cliPrefs 是 Server 侧的包装，Cfg 为 nil 时按开启处理
func (s *Server) cliPrefs() CLIPrefs {
	if s.Cfg == nil {
		return CLIPrefs{AllowHostResolveForCli: true}
	}
	return readCLIPrefs(s.Cfg.ConfigDir)
}
