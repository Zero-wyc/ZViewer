package hghub

// HPP 插件源码转换
//
// 插件是 ES 模块，goja 不支持 module 语法，导入时用 esbuild 转成 IIFE
// 并挂到全局 __hpp
//
// 第三方插件顶层语法五花八门，手写正则重写会漏；esbuild 是纯 Go，不启子进程
//
// Target 定在 ES2017：goja 对 ??=、类私有字段等新语法支持不完全

import (
	"fmt"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

// hppGlobalName 是转换后导出对象的全局名
const hppGlobalName = "__hpp"

// transformPluginSource 把 ESM 插件源码转成可在 goja 里直接跑的 IIFE，
// 语法错误带回 esbuild 的定位信息供导入界面展示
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
