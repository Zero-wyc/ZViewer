//go:build windows && amd64

package shareaudio

import (
	"os"
	"strings"
	"testing"
)

// 页面按「程序」记住选择，存的是 exe 全路径；开始共享时靠 ResolveNames 换成
// 当前 pid。这条测试确认两种写法都还能解析到本进程：
//   - 全路径（新数据，大小写不敏感）
//   - exe 文件名（老数据）
func TestResolveNames(t *testing.T) {
	self := uint32(os.Getpid())
	path := processImagePath(self)
	if strings.TrimSpace(path) == "" {
		t.Skip("拿不到本进程 exe 路径，跳过")
	}
	base := path[strings.LastIndexAny(path, "\\/")+1:]
	cases := map[string][]string{
		"全路径":   {path},
		"全路径大写": {strings.ToUpper(path)},
		"文件名":   {base},
		"文件名去后缀": {strings.TrimSuffix(strings.ToLower(base), ".exe")},
	}
	for name, names := range cases {
		pids := ResolveNames(names)
		found := false
		for _, pid := range pids {
			if pid == self {
				found = true
			}
		}
		if !found {
			t.Errorf("%s: ResolveNames(%v) = %v，没解析出本进程 %d", name, names, pids, self)
		}
	}
	if pids := ResolveNames([]string{"绝对不存在的程序-xyz.exe"}); len(pids) != 0 {
		t.Errorf("不存在的程序不该解析出 pid，得到 %v", pids)
	}
}
