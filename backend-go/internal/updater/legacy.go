package updater

import (
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// nodeLegacyExecutables 是 v4 发布包携带、v5 起不再使用的可执行文件
//
// Go 版只跑 zviewer-backend，前端静态文件由后端托管，证书由 zviewer-server --gen-cert 生成
var nodeLegacyExecutables = []string{
	"zviewer-frontend.exe",
	"zviewer-frontend",
	"zviewer-cert.exe",
	"zviewer-cert",
}

// nodeLegacyDirs 只在发布包布局下删除
//
// node_modules 与 backend 是 v4 的运行/源码目录，源码树里仍可能有用，
// 所以由 isReleaseLayout 做闸门
var nodeLegacyDirs = []string{
	"node_modules",
	"backend",
}

// legacyMediaExts 是 v4 媒体服务写在 MEDIA_DIR 里的产物后缀
//
// Go 版推流是内存转封装，不落盘
var legacyMediaExts = []string{".ts", ".m3u8", ".flv", ".m4s"}

// CleanupResult 是一次遗留文件清理的结果
type CleanupResult struct {
	// Removed 是被删掉的条目（相对 root 的路径，目录带尾斜杠）
	Removed []string
	// Freed 是释放的字节数
	Freed int64
}

// Empty 表示什么都没删
func (r CleanupResult) Empty() bool { return len(r.Removed) == 0 }

// CleanLegacyArtifacts 清理 v4 升到 v5 后不再需要的文件
//
// 每次后端启动执行一次，幂等，只做 Stat 与少量删除，覆盖更新脚本、手动覆盖、解压重装各种路径
//
// 可执行文件在任何布局都删（zviewer-frontend / zviewer-cert）；目录与媒体缓存
// 只在发布包布局下删，见 isReleaseLayout
//
// 任何一步失败都只记日志，清理失败不影响服务启动
func CleanLegacyArtifacts(root, mediaDir string, logf func(string, ...any)) CleanupResult {
	var result CleanupResult
	if strings.TrimSpace(root) == "" {
		return result
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}

	release := isReleaseLayout(root)

	for _, name := range nodeLegacyExecutables {
		target := filepath.Join(root, name)
		info, err := os.Lstat(target)
		if err != nil || info.IsDir() {
			continue
		}
		result.Freed += info.Size()
		if err := os.Remove(target); err != nil {
			logf("[cleanup] 删除 %s 失败: %v", name, err)
			continue
		}
		result.Removed = append(result.Removed, name)
	}

	if release {
		for _, name := range nodeLegacyDirs {
			target := filepath.Join(root, name)
			info, err := os.Lstat(target)
			if err != nil || !info.IsDir() {
				continue
			}
			size := dirSize(target)
			if err := os.RemoveAll(target); err != nil {
				logf("[cleanup] 删除 %s 失败: %v", name, err)
				continue
			}
			result.Freed += size
			result.Removed = append(result.Removed, name+"/")
		}
	}

	if release && strings.TrimSpace(mediaDir) != "" {
		files, bytes := cleanLegacyMedia(mediaDir, logf)
		if files > 0 {
			result.Freed += bytes
			result.Removed = append(result.Removed, "媒体缓存 "+itoa(files)+" 个文件")
		}
	}

	sort.Strings(result.Removed)
	return result
}

// isReleaseLayout 判断 root 是不是解压即用的发布目录
//
// 有 frontend/dist/index.html、没有 frontend/src、没有 .git 三者同时满足才算
// 源码树里的 node_modules 与 backend 属于开发者，不能动
func isReleaseLayout(root string) bool {
	if _, err := os.Stat(filepath.Join(root, ".git")); err == nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(root, "frontend", "src")); err == nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(root, "frontend", "dist", "index.html")); err != nil {
		return false
	}
	return true
}

// cleanLegacyMedia 删除 MEDIA_DIR 里 v4 媒体服务留下的切片文件，返回文件数与字节数
func cleanLegacyMedia(mediaDir string, logf func(string, ...any)) (int, int64) {
	var count int
	var bytes int64

	_ = filepath.WalkDir(mediaDir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		matched := false
		for _, want := range legacyMediaExts {
			if ext == want {
				matched = true
				break
			}
		}
		if !matched {
			return nil
		}
		info, statErr := entry.Info()
		if statErr == nil {
			bytes += info.Size()
		}
		if removeErr := os.Remove(path); removeErr != nil {
			logf("[cleanup] 删除媒体缓存 %s 失败: %v", path, removeErr)
			return nil
		}
		count++
		return nil
	})
	return count, bytes
}

// dirSize 计算目录总大小，删除前统计，只用于日志
func dirSize(root string) int64 {
	var total int64
	_ = filepath.WalkDir(root, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		if info, statErr := entry.Info(); statErr == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}

// itoa 是 strconv.Itoa 的最小替代，避免为一个数字引入 strconv
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}
