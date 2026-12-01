package updater

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// ApplyUpdate 从 GitHub Releases 拉最新产物并触发更新
func (s *Service) ApplyUpdate(
	ctx context.Context,
	includePrerelease bool,
	onStage func(StageEvent),
) (*Result, error) {
	info, err := s.GetUpdateInfo(ctx, includePrerelease)
	if err != nil {
		return nil, err
	}
	if info.DownloadURL == "" {
		return nil, errors.New("未找到可用的下载地址")
	}

	// settings 可能在检查更新后被改动，CDN 配置需重新读取
	cdn, err := s.cdn(ctx)
	if err != nil {
		return nil, err
	}
	// GitCode 附件直连华为云对象存储，套 CDN 前缀无效且失败文案会误导用户
	if info.Source == SourceGitCode {
		cdn = nil
	}
	downloadURL := info.DownloadURL
	if cdn != nil && cdn.proxyURL != "" {
		downloadURL = ApplyCDNToURL(downloadURL, cdn.proxyURL)
		logf("CDN 加速: %s", cdn.proxyURL)
	}

	return s.applyArchive(ctx, nil, downloadURL, info.AssetName, onStage, cdn)
}

// ApplyUpdateFromFile 用用户上传的压缩包触发更新
func (s *Service) ApplyUpdateFromFile(
	ctx context.Context,
	data []byte,
	filename string,
	onStage func(StageEvent),
) (*Result, error) {
	lower := strings.ToLower(filename)
	if !strings.HasSuffix(lower, ".zip") && !strings.HasSuffix(lower, ".tar.gz") {
		return nil, errors.New("仅支持 .zip 或 .tar.gz 格式的压缩包")
	}
	archiveName := "uploaded-update.zip"
	if strings.HasSuffix(lower, ".tar.gz") {
		archiveName = "uploaded-update.tar.gz"
	}
	return s.applyArchive(ctx, data, "", archiveName, onStage, nil)
}

// applyArchive 是两条更新路径的公共实现
//
// downloadURL 非空时流式下载并上报进度，否则把 data 直接落盘
//
// 不替换任何运行中的文件：只准备 .update-temp 与一份脚本，detached 拉起脚本即返回，
// 由脚本先停进程再覆盖文件。Windows 拒绝覆盖运行中的 exe，Linux 覆盖运行中的 ELF 会 SIGBUS
//
// 脚本来源见 installScript，更新包自带的优先，包内没有才用内嵌模板
func (s *Service) applyArchive(
	ctx context.Context,
	data []byte,
	downloadURL string,
	archiveFilename string,
	onStage func(StageEvent),
	cdn *cdnConfig,
) (*Result, error) {
	emit := func(event StageEvent) {
		if onStage != nil {
			onStage(event)
		}
	}

	root := s.Root
	tempDir := filepath.Join(root, ".update-temp")
	archivePath := filepath.Join(tempDir, archiveFilename)

	if _, err := os.Stat(tempDir); err == nil {
		if err := os.RemoveAll(tempDir); err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(tempDir, 0o755); err != nil {
		return nil, err
	}

	// 失败时清掉临时目录，成功时保留（脚本自己会 rm -rf）
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(tempDir)
		}
	}()

	if downloadURL != "" {
		err := s.DownloadFile(ctx, downloadURL, archivePath, func(received, total int64) {
			emit(StageEvent{Stage: StageDownloading, Received: received, Total: total})
		}, cdn)
		if err != nil {
			emit(StageEvent{Stage: StageError, Message: err.Error()})
			return nil, err
		}
	} else {
		if err := os.WriteFile(archivePath, data, 0o644); err != nil {
			emit(StageEvent{Stage: StageError, Message: err.Error()})
			return nil, err
		}
	}

	emit(StageEvent{Stage: StageExtracting})
	if err := extractArchive(archivePath, tempDir); err != nil {
		emit(StageEvent{Stage: StageError, Message: err.Error()})
		return nil, err
	}

	extractedDir := findExtractedDir(tempDir)

	emit(StageEvent{Stage: StageStarting})
	isWindows := s.goos() == "windows"
	// Docker 用专用脚本：不重启进程，而是留标记后退出，由 entrypoint 拉起
	dockerMode := !isWindows && s.inDocker()

	// 安装策略由发行包决定，这里只负责把运行环境告诉它
	mode, tag := "native", "[更新脚本]"
	if dockerMode {
		mode, tag = "docker", "[Docker 更新脚本]"
	}

	scriptPath, err := s.installScript(root, tempDir, extractedDir, isWindows, mode, tag)
	if err != nil {
		emit(StageEvent{Stage: StageError, Message: err.Error()})
		return nil, err
	}
	spawn := s.spawnFn
	if spawn == nil {
		spawn = spawnScript
	}
	env := installerEnv(root, tempDir, extractedDir, mode, tag, LocalVersion(root))
	if err := spawn(isWindows, scriptPath, root, env); err != nil {
		emit(StageEvent{Stage: StageError, Message: err.Error()})
		return nil, err
	}

	successMessage := "更新已触发，后台将自动替换文件并重启服务"
	if dockerMode {
		successMessage = "更新已触发，后台将自动替换文件并在容器内重启后端进程"
	}
	emit(StageEvent{Stage: StageDone, Message: successMessage})
	ok = true
	return &Result{Success: true, Message: successMessage}, nil
}

// findExtractedDir 定位解压后的真实产物目录
//
// Release 包可能直接把文件铺在根上，也可能外面套一层目录；只有单层目录且其中含
// zviewer-* / start.sh / start.bat 时才认定为产物目录，只看目录数量会把含 config/ 的包认错
func findExtractedDir(tempDir string) string {
	entries, err := os.ReadDir(tempDir)
	if err != nil {
		return tempDir
	}
	filtered := make([]os.DirEntry, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		// 压缩包本身也在 tempDir 里，需排除
		if strings.HasSuffix(name, ".zip") || strings.HasSuffix(name, ".tar.gz") {
			continue
		}
		filtered = append(filtered, entry)
	}
	if len(filtered) != 1 || !filtered[0].IsDir() {
		return tempDir
	}
	only := filepath.Join(tempDir, filtered[0].Name())
	subEntries, err := os.ReadDir(only)
	if err != nil {
		return tempDir
	}
	for _, entry := range subEntries {
		name := entry.Name()
		if strings.HasPrefix(name, "zviewer-") || name == "start.bat" || name == "start.sh" {
			return only
		}
	}
	return tempDir
}
