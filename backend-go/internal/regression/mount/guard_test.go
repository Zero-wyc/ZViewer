package mountregression

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

// regressionGroup 描述挂载源播放链路修复中的一组回归测试。
// 每组对应一个修复主题，包路径相对于 backend-go 模块根目录。
type regressionGroup struct {
	name  string
	pkg   string
	tests []string
}

// regressionGroups 覆盖 commit 5e63a70b 新增的 13 个回归测试，按修复主题归为 9 组。
// 新增或重命名回归测试时同步更新此表，避免回归测试被静默漏跑。
var regressionGroups = []regressionGroup{
	{
		name: "直链解析强制刷新与锚定挂载最新地址",
		pkg:  "./internal/api",
		tests: []string{
			"TestDirectResolveForceRefreshBypassesCache",
			"TestDirectResolveUsesAnchoredMountServerURL",
		},
	},
	{
		name:  "Emby HLS 改写保留原始 query",
		pkg:   "./internal/api",
		tests: []string{"TestRewriteEmbyHLSURIPreservesQuery"},
	},
	{
		name: "WebDAV 直链回落与 AList 错误/raw_url 解析",
		pkg:  "./internal/api",
		tests: []string{
			"TestResolveWebDAVDirectLinkFallsBackForPlainServer",
			"TestResolveWebDAVDirectLinkReportsAListError",
			"TestResolveWebDAVDirectLinkUsesAListRawURL",
		},
	},
	{
		name:  "影片 URL 上游令牌脱敏",
		pkg:   "./internal/api",
		tests: []string{"TestSanitizeMovieURLStripsUpstreamToken"},
	},
	{
		name:  "Emby movie-source 中转模式省略 directUrl",
		pkg:   "./internal/api",
		tests: []string{"TestEmbyMovieSourceOmitsDirectURLInRelayMode"},
	},
	{
		name: "解析负载省略直链与多音轨严格转码判定",
		pkg:  "./internal/mediaapi",
		tests: []string{
			"TestBuildResolvePayloadOmitsDirectURL",
			"TestBuildResolvePayloadMultiAudioStrictest",
		},
	},
	{
		name:  "OpenList InvalidateMount 清理 raw_url 缓存",
		pkg:   "./internal/openlist",
		tests: []string{"TestInvalidateMountClearsCachedRawURL"},
	},
	{
		name:  "代理上游按状态码刷新直链并重试",
		pkg:   "./internal/proxy",
		tests: []string{"TestProxyRetriesUpstreamRetryStatus"},
	},
	{
		name:  "Store 保留 Emby stream 查询参数",
		pkg:   "./internal/store",
		tests: []string{"TestPreserveEmbyStreamQuery"},
	},
}

// TestMountRegressionGroups 验证 9 组挂载回归测试均真实执行且通过。
// 使用 -count=1 绕过测试缓存，并解析 -v 输出确认每个用例都有顶层 PASS 记录，
// 防止 -run 写错或被跳过时出现"假绿"。
func TestMountRegressionGroups(t *testing.T) {
	if testing.Short() {
		t.Skip("跳过回归测试守卫（-short）")
	}

	if len(regressionGroups) != 9 {
		t.Fatalf("回归分组数量应为 9，实际 %d", len(regressionGroups))
	}

	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Fatalf("找不到 go 可执行文件: %v", err)
	}
	root, err := moduleRoot()
	if err != nil {
		t.Fatalf("定位 backend-go 模块根目录失败: %v", err)
	}

	seen := make(map[string]string)
	for _, group := range regressionGroups {
		group := group
		t.Run(group.name, func(t *testing.T) {
			if len(group.tests) == 0 {
				t.Fatalf("分组 %q 未配置测试用例", group.name)
			}
			for _, name := range group.tests {
				if prev, ok := seen[name]; ok {
					t.Fatalf("用例 %s 在分组 %q 与 %q 中重复出现", name, prev, group.name)
				}
				seen[name] = group.name
			}

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			defer cancel()

			runPattern := "^(?:" + strings.Join(group.tests, "|") + ")$"
			cmd := exec.CommandContext(ctx, goBin, "test", "-count=1", "-v", "-run", runPattern, group.pkg)
			cmd.Dir = root
			out, err := cmd.CombinedOutput()
			if ctx.Err() == context.DeadlineExceeded {
				t.Fatalf("运行 %s 超时\n%s", group.pkg, out)
			}
			if err != nil {
				t.Fatalf("运行 %s 失败: %v\n%s", group.pkg, err, out)
			}

			for _, name := range group.tests {
				requireVerdict(t, string(out), name)
			}
		})
	}
}

// requireVerdict 要求测试输出中存在顶层 "--- PASS: <name> (" 且没有对应 SKIP/FAIL。
func requireVerdict(t *testing.T, output, name string) {
	t.Helper()
	quoted := regexp.QuoteMeta(name)
	passRe := regexp.MustCompile(`(?m)^--- PASS: ` + quoted + ` \(`)
	skipRe := regexp.MustCompile(`(?m)^--- SKIP: ` + quoted + ` \(`)
	failRe := regexp.MustCompile(`(?m)^--- FAIL: ` + quoted + ` \(`)
	switch {
	case skipRe.MatchString(output):
		t.Fatalf("回归用例 %s 被跳过，必须实际执行", name)
	case failRe.MatchString(output):
		t.Fatalf("回归用例 %s 失败", name)
	case !passRe.MatchString(output):
		t.Fatalf("回归用例 %s 未出现在 go test 输出中（可能被改名或 -run 未匹配）", name)
	}
}

// moduleRoot 从本测试文件所在目录逐级向上查找 go.mod，返回 backend-go 模块根目录。
func moduleRoot() (string, error) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return "", os.ErrNotExist
	}
	dir := filepath.Dir(file)
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", os.ErrNotExist
		}
		dir = parent
	}
}
