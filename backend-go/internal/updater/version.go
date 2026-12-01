package updater

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// LocalVersion 读取本机版本号，即项目根 package.json 的 version
//
// 读不到返回 "0.0.0"，版本号只影响更新提示，不阻断流程
// GUI 分发包的根目录是壳，后端产物在 runtime/ 下，所以还要看 runtime/package.json
func LocalVersion(root string) string {
	for _, path := range []string{
		filepath.Join(root, "package.json"),
		filepath.Join(root, "runtime", "package.json"),
	} {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var pkg struct {
			Version string `json:"version"`
		}
		if err := json.Unmarshal(raw, &pkg); err == nil && pkg.Version != "" {
			log.Printf("[updater] 本地版本: %s (读取自 %s)", pkg.Version, path)
			return pkg.Version
		}
	}
	log.Printf("[updater] 读取版本号失败: %s", filepath.Join(root, "package.json"))
	return "0.0.0"
}

// IsDevVersion 判断版本号是否为 CI 的 dev 构建（0.0.0-dev.<sha>）
//
// dev 构建无法与正式版做语义化比较，检查更新时一律视为有更新
func IsDevVersion(version string) bool {
	return strings.HasPrefix(version, "0.0.0-dev.")
}

// PlatformAssetName 返回当前平台的发布产物名：Windows 只有 zip，其它平台 tar.gz
//
// goos 显式传入，测试才能覆盖两个分支
func PlatformAssetName(goos string) string {
	if goos == "windows" {
		return "zviewer-windows-x64.zip"
	}
	return "zviewer-linux-x64.tar.gz"
}

// CompareVersions 比较两个版本号，返回 >0 表示 a 更新
//
// 先剥一个前导 v，按 - 切出数值核与 prerelease 后缀；数值核逐段比较，段数不足按 0 补齐；
// 数值相同时无 prerelease 者更新，两者都有 prerelease 时按字典序
//
// 段值按 Number(x) || 0 归一而非严格整数解析，是为了匹配 CI 产出的 0.0.0-dev.<sha>：
// 非数字段一律当 0，否则会出现「一端认为相等、另一端认为更旧」
func CompareVersions(a, b string) int {
	pa, pva := parseVersion(a)
	pb, pvb := parseVersion(b)
	n := len(pa)
	if len(pb) > n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		var va, vb float64
		if i < len(pa) {
			va = pa[i]
		}
		if i < len(pb) {
			vb = pb[i]
		}
		if va > vb {
			return 1
		}
		if va < vb {
			return -1
		}
	}
	if pva == "" && pvb != "" {
		return 1
	}
	if pva != "" && pvb == "" {
		return -1
	}
	if pva != pvb {
		return strings.Compare(pva, pvb)
	}
	return 0
}

// parseVersion 拆出数值核与 prerelease 后缀
func parseVersion(v string) ([]float64, string) {
	normalized := strings.TrimPrefix(v, "v")
	core := normalized
	pre := ""
	if idx := strings.Index(normalized, "-"); idx >= 0 {
		core = normalized[:idx]
		pre = normalized[idx+1:]
	}
	segments := strings.Split(core, ".")
	parts := make([]float64, 0, len(segments))
	for _, seg := range segments {
		parts = append(parts, jsNumberOrZero(seg))
	}
	return parts, pre
}

// jsNumberOrZero 等价于 JS 的 Number(x) || 0
//
// JS 的 Number 对空串、空白串、非数字串分别给 0、0、NaN，三者归一后都是 0；
// ParseFloat 恰好也只在这些情况下失败，比 Number 更严格（不接受 0x 前缀与 Infinity，
// 版本号里不会出现）
func jsNumberOrZero(s string) float64 {
	f, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil {
		return 0
	}
	// Number('NaN') 是 NaN，NaN || 0 也是 0
	if f != f {
		return 0
	}
	return f
}
