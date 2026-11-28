package hghub

// HPP 插件源码转换。
//
// HPP 插件是 ES 模块（`export const meta` + `export default`），而 goja 不支持
// ES Module（parser 里没有 module 语法），所以导入时先用 esbuild 把源码转成
// IIFE 并挂到全局 `__hpp` 上，运行时再从这个对象里取导出。
//
// 用 esbuild 而不自己写正则替换：插件是第三方代码，顶层语法五花八门
// （`export { meta }`、`const meta = {...}; export default`、类字段、可选链），
// 手写重写器一定会漏。esbuild 是纯 Go，不启子进程，符合「不引入 Node」的约束。
//
// Target 定在 ES2017：goja 支持 async/await（ES2017）与大部分 ES2020 语法，
// 但 `??=`、类私有字段这类新语法支持不完全，让 esbuild 顺手降级更省事。

import (
	"fmt"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

// hppGlobalName 是转换后导出对象的全局名。
const hppGlobalName = "__hpp"

// transformPluginSource 把 ESM 插件源码转成可在 goja 里直接跑的 IIFE。
//
// 返回值是转换后的脚本；语法错误会带回 esbuild 的定位信息，导入界面直接展示。
func transformPluginSource(source string) (string, error) {
	trimmed := strings.TrimSpace(source)
	if trimmed == "" {
		return "", fmt.Errorf("插件内容为空")
	}

	result := api.Transform(trimmed, api.TransformOptions{
		Loader:        api.LoaderJS,
		Format:        api.FormatIIFE,
		GlobalName:    hppGlobalName,
		Target:        api.ES2017,
		LegalComments: api.LegalCommentsNone,
		LogLevel:      api.LogLevelSilent,
	})
	if len(result.Errors) > 0 {
		messages := make([]string, 0, len(result.Errors))
		for _, item := range result.Errors {
			where := ""
			if item.Location != nil {
				where = fmt.Sprintf("（第 %d 行第 %d 列）", item.Location.Line, item.Location.Column+1)
			}
			messages = append(messages, item.Text+where)
		}
		return "", fmt.Errorf("插件语法错误：%s", strings.Join(messages, "；"))
	}
	return string(result.Code), nil
}
