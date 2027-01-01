package hghub

// hg.html 的实现（HPP 04 §9）
//
// 上游绝大多数只有页面可解析，宿主用 x/net/html + cascadia 提供解析，
// 选择器语义与爬虫规则引擎一致
//
// 节点句柄只在创建它的那次调用内有效，同一次调用里 parent() 与 children()
// 返回的对象必须能互相比较，所以按 *html.Node 缓存句柄

import (
	"strings"

	"github.com/andybalholm/cascadia"
	"github.com/dop251/goja"
	"golang.org/x/net/html"
)

// maxHTMLBytes 是 hg.html.parse 的输入上限，8 MiB（HPP 04 §9）
const maxHTMLBytes = 8 << 20

// htmlHost 持有一次调用内的节点句柄缓存
type htmlHost struct {
	vm    *goja.Runtime
	nodes map[*html.Node]*goja.Object
}

func newHTMLHost(vm *goja.Runtime) *htmlHost {
	return &htmlHost{vm: vm, nodes: map[*html.Node]*goja.Object{}}
}

// install 把 hg.html 挂到 hg 对象上
func (h *htmlHost) install(target *goja.Object) {
	namespace := h.vm.NewObject()
	_ = namespace.Set("parse", func(call goja.FunctionCall) goja.Value {
		source := call.Argument(0).String()
		if len(source) > maxHTMLBytes {
			panic(h.vm.NewTypeError("HTML 超过 8 MiB 上限"))
		}
		node, err := html.Parse(strings.NewReader(source))
		if err != nil {
			panic(h.vm.NewTypeError("HTML 解析失败：" + err.Error()))
		}
		return h.wrap(node)
	})
	_ = target.Set("html", namespace)
}

// wrap 把一个 DOM 节点包成 JS 对象，带缓存以保证同一节点同一句柄
func (h *htmlHost) wrap(node *html.Node) *goja.Object {
	if node == nil {
		return nil
	}
	if existing, ok := h.nodes[node]; ok {
		return existing
	}
	object := h.vm.NewObject()
	h.nodes[node] = object

	tag := node.Data
	if node.Type == html.DocumentNode {
		tag = "#document"
	}
	_ = object.Set("tag", tag)

	_ = object.Set("select", func(call goja.FunctionCall) goja.Value {
		// 插件里大量使用逗号分组选择器（".a, .b"），Parse 只认单个选择器
		selector, compileErr := cascadia.ParseGroup(call.Argument(0).String())
		if compileErr != nil {
			panic(h.vm.NewTypeError("选择器不合法：" + compileErr.Error()))
		}
		matched := cascadia.QueryAll(node, selector)
		out := make([]any, 0, len(matched))
		for _, item := range matched {
			// cascadia 会把自身也匹配算进来，DOM 的 querySelectorAll 不会，
			// 不排除的话 div.select("div") 会多出一个自己
			if item == node {
				continue
			}
			out = append(out, h.wrap(item))
		}
		return h.vm.ToValue(out)
	})

	_ = object.Set("first", func(call goja.FunctionCall) goja.Value {
		// 与 select 保持一致，first 也可能传分组选择器
		selector, compileErr := cascadia.ParseGroup(call.Argument(0).String())
		if compileErr != nil {
			panic(h.vm.NewTypeError("选择器不合法：" + compileErr.Error()))
		}
		found := cascadia.Query(node, selector)
		if found == nil {
			return goja.Null()
		}
		return h.wrap(found)
	})

	_ = object.Set("text", func(goja.FunctionCall) goja.Value {
		builder := strings.Builder{}
		collectText(node, &builder)
		return h.vm.ToValue(collapseSpace(builder.String()))
	})

	_ = object.Set("ownText", func(goja.FunctionCall) goja.Value {
		builder := strings.Builder{}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			if child.Type == html.TextNode {
				builder.WriteString(child.Data)
			}
		}
		return h.vm.ToValue(collapseSpace(builder.String()))
	})

	_ = object.Set("attr", func(call goja.FunctionCall) goja.Value {
		name := call.Argument(0).String()
		for _, attribute := range node.Attr {
			if strings.EqualFold(attribute.Key, name) {
				return h.vm.ToValue(attribute.Val)
			}
		}
		return goja.Null()
	})

	_ = object.Set("attrs", func(goja.FunctionCall) goja.Value {
		out := h.vm.NewObject()
		for _, attribute := range node.Attr {
			_ = out.Set(attribute.Key, attribute.Val)
		}
		return out
	})

	_ = object.Set("html", func(goja.FunctionCall) goja.Value {
		builder := strings.Builder{}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			_ = html.Render(&builder, child)
		}
		return h.vm.ToValue(builder.String())
	})

	_ = object.Set("outerHtml", func(goja.FunctionCall) goja.Value {
		builder := strings.Builder{}
		_ = html.Render(&builder, node)
		return h.vm.ToValue(builder.String())
	})

	_ = object.Set("parent", func(goja.FunctionCall) goja.Value {
		if node.Parent == nil {
			return goja.Null()
		}
		return h.wrap(node.Parent)
	})

	_ = object.Set("children", func(goja.FunctionCall) goja.Value {
		out := []any{}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			if child.Type != html.ElementNode {
				continue
			}
			out = append(out, h.wrap(child))
		}
		return h.vm.ToValue(out)
	})

	return object
}

// collectText 收集可见文本，跳过 script、style 与注释
func collectText(node *html.Node, builder *strings.Builder) {
	if node.Type == html.TextNode {
		builder.WriteString(node.Data)
		return
	}
	if node.Type == html.ElementNode {
		switch node.Data {
		case "script", "style", "noscript":
			return
		}
	}
	for child := node.FirstChild; child != nil; child = child.NextSibling {
		collectText(child, builder)
	}
}

// collapseSpace 折叠连续空白并去掉首尾空白，对齐协议里 text() 的语义
func collapseSpace(value string) string {
	fields := strings.Fields(value)
	return strings.Join(fields, " ")
}
