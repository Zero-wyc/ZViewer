package updater

import (
	"embed"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// templateFS 内嵌更新脚本模板
//
// 模板是旧包的兼容通道：新包自带 install-update.sh/.bat，走 installer.go，
// 这里只服务包内没有安装脚本的旧包；新增文件必须先加进包内脚本，改模板无济于事
//
// 模板由 scripts/dump-updater-templates.js 从旧版源码原样导出
// 反斜杠续行会被语言层吃掉，手抄的字节必然不一致，而脚本要原样落盘交给 cmd/bash
//
//go:embed templates/*.tmpl
var templateFS embed.FS

const (
	templateApplySh  = "templates/apply-update.sh.tmpl"
	templateApplyBat = "templates/apply-update.bat.tmpl"
	templateStop     = "templates/sh-stop-docker.tmpl"
	templateApply    = "templates/sh-apply-docker.tmpl"
	templateFinish   = "templates/sh-finish-docker.tmpl"
	templateStopX    = "templates/sh-stop-linux.tmpl"
	templateApplyX   = "templates/sh-apply-linux.tmpl"
	templateFinishX  = "templates/sh-finish-linux.tmpl"
)

// placeholderPattern 匹配 {{name}} 形式的占位符
var placeholderPattern = regexp.MustCompile(`\{\{(\w+)\}\}`)

func readTemplate(name string) string {
	raw, err := templateFS.ReadFile(name)
	if err != nil {
		// 文件由 embed 保证存在，读不到说明构建有问题，直接 panic 而不是静默降级
		panic(fmt.Sprintf("[updater] 读取脚本模板失败: %s: %v", name, err))
	}
	return string(raw)
}

// renderTemplate 按占位符注入变量
//
// 最多四轮替换，差异段自身可能再带占位符（STOP_SECTION 里还有 {{TAG}}）
// 变量缺失立即报错：生成半成品脚本比失败更糟，那份脚本会以 root 权限跑一遍半截流程
func renderTemplate(template string, vars map[string]string) (string, error) {
	out := template
	for round := 0; round < 4; round++ {
		if !placeholderPattern.MatchString(out) {
			break
		}
		missing := ""
		out = placeholderPattern.ReplaceAllStringFunc(out, func(match string) string {
			key := match[2 : len(match)-2]
			value, ok := vars[key]
			if !ok {
				if missing == "" {
					missing = key
				}
				return match
			}
			return value
		})
		if missing != "" {
			return "", fmt.Errorf("[updater] 脚本模板占位符未提供: %s", missing)
		}
	}
	return out, nil
}

// writeApplyUpdateBat 生成 Windows 更新批处理
//
// bat 必须 CRLF，cmd.exe 解析 LF 换行的 bat 会直接报错跑不动
func writeApplyUpdateBat(root, tempDir, extractedDir string) (string, error) {
	content, err := renderTemplate(readTemplate(templateApplyBat), map[string]string{
		"ROOT":          root,
		"TEMP_DIR":      tempDir,
		"EXTRACTED_DIR": extractedDir,
	})
	if err != nil {
		return "", err
	}
	batPath := filepath.Join(root, "apply-update.bat")
	content = strings.ReplaceAll(content, "\r\n", "\n")
	content = strings.ReplaceAll(content, "\n", "\r\n")
	if err := os.WriteFile(batPath, []byte(content), 0o644); err != nil {
		return "", err
	}
	return batPath, nil
}

// writeDockerUpdateSh 生成容器内更新脚本
//
// 与裸机版的差异全在差异段：先 touch .restart-backend 让 entrypoint 知道这次退出是更新
// 而不是崩溃，再按 PID 发 SIGTERM 做 graceful shutdown，最后 kill 自己让 entrypoint 重启后端
func writeDockerUpdateSh(root, tempDir, extractedDir string) (string, error) {
	content, err := renderTemplate(readTemplate(templateApplySh), map[string]string{
		"ROOT":           root,
		"TEMP_DIR":       tempDir,
		"EXTRACTED_DIR":  extractedDir,
		"TAG":            "[Docker 更新脚本]",
		"EXTRA_VARS":     `RESTART_MARKER="$ROOT/.restart-backend"`,
		"AFTER_BACKUP":   "",
		"STOP_SECTION":   readTemplate(templateStop),
		"APPLY_SECTION":  readTemplate(templateApply),
		"FINISH_SECTION": readTemplate(templateFinish),
	})
	if err != nil {
		return "", err
	}
	shPath := filepath.Join(root, "apply-update.sh")
	if err := os.WriteFile(shPath, []byte(content), 0o755); err != nil {
		return "", err
	}
	return shPath, nil
}

// writeApplyUpdateSh 生成裸机 Linux 更新脚本
func writeApplyUpdateSh(root, tempDir, extractedDir string) (string, error) {
	content, err := renderTemplate(readTemplate(templateApplySh), map[string]string{
		"ROOT":           root,
		"TEMP_DIR":       tempDir,
		"EXTRACTED_DIR":  extractedDir,
		"TAG":            "[更新脚本]",
		"EXTRA_VARS":     "SELF_PID=$$",
		"AFTER_BACKUP":   `  rm -rf "$CONFIG_DIR"`,
		"STOP_SECTION":   readTemplate(templateStopX),
		"APPLY_SECTION":  readTemplate(templateApplyX),
		"FINISH_SECTION": readTemplate(templateFinishX),
	})
	if err != nil {
		return "", err
	}
	shPath := filepath.Join(root, "apply-update.sh")
	if err := os.WriteFile(shPath, []byte(content), 0o755); err != nil {
		return "", err
	}
	return shPath, nil
}
