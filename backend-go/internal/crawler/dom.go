package crawler

import (
	"strings"

	"github.com/PuerkitoBio/goquery"
	"github.com/andybalholm/cascadia"
)

// HTML 抽取层，基于 x/net/html + goquery/cascadia，支持规则用到的选择器子集：
// tag、*、#id、.class、[attr] 及 = * ^ $ ~ 变体、后代与子代组合子、选择器组、
// :first-child、:last-child、:nth-child(n|odd|even)、:contains("text")、:not(...)
//
// 解析按 HTML5 算法补全 html/head/body；innerHTML 取序列化结果，保留原始引号与注释

// DOM 是一份解析好的文档
type DOM struct {
	doc *goquery.Document
}

// ParseHTML 解析 HTML，解析器容忍畸形输入，只有 reader 出错才返回错误
func ParseHTML(text string) (*DOM, error) {
	doc, err := goquery.NewDocumentFromReader(strings.NewReader(text))
	if err != nil {
		return nil, RuleErrorf("HTML 解析失败: %v", err)
	}
	return &DOM{doc: doc}, nil
}

// SelectAll 返回文档序全部匹配项
func (d *DOM) SelectAll(selector string) ([]*goquery.Selection, error) {
	return selectAllWithin(d.doc.Selection, selector)
}

// SelectOne 返回文档序第一个匹配项，没有则 nil
func (d *DOM) SelectOne(selector string) (*goquery.Selection, error) {
	return selectOneWithin(d.doc.Selection, selector)
}

// SelectAll 在节点内部查找，不含自身
func SelectAll(node *goquery.Selection, selector string) ([]*goquery.Selection, error) {
	if node == nil {
		return nil, nil
	}
	return selectAllWithin(node, selector)
}

// SelectOne 在节点内部查找第一个，不含自身
func SelectOne(node *goquery.Selection, selector string) (*goquery.Selection, error) {
	if node == nil {
		return nil, nil
	}
	return selectOneWithin(node, selector)
}

func selectAllWithin(root *goquery.Selection, selector string) ([]*goquery.Selection, error) {
	trimmed := strings.TrimSpace(selector)
	if trimmed == "" {
		return nil, RuleError("选择器不能为空", nil)
	}
	matched := root.Find(trimmed)
	if matched.Length() == 0 {
		// Find 对非法选择器静默返回空集，显式编译一次以区分「写错」与「没匹配」
		if _, err := cascadia.Compile(trimmed); err != nil {
			return nil, RuleErrorf("选择器无效 %s: %v", trimmed, err)
		}
		return nil, nil
	}
	nodes := make([]*goquery.Selection, 0, matched.Length())
	matched.Each(func(_ int, item *goquery.Selection) {
		nodes = append(nodes, item)
	})
	return nodes, nil
}

func selectOneWithin(root *goquery.Selection, selector string) (*goquery.Selection, error) {
	trimmed := strings.TrimSpace(selector)
	if trimmed == "" {
		return nil, RuleError("选择器不能为空", nil)
	}
	matched := root.Find(trimmed)
	if matched.Length() == 0 {
		if _, err := cascadia.Compile(trimmed); err != nil {
			return nil, RuleErrorf("选择器无效 %s: %v", trimmed, err)
		}
		return nil, nil
	}
	return matched.First(), nil
}

// ValidateSelector 只校验语法，不要求匹配节点，用于规则校验期
func ValidateSelector(selector string) error {
	trimmed := strings.TrimSpace(selector)
	if trimmed == "" {
		return RuleError("选择器不能为空", nil)
	}
	if _, err := cascadia.Compile(trimmed); err != nil {
		return RuleErrorf("选择器无效 %s: %v", trimmed, err)
	}
	return nil
}

// NodeText 返回节点文本，空白折叠为单空格并去首尾
func NodeText(node *goquery.Selection) string {
	if node == nil {
		return ""
	}
	return CollapseSpace(node.Text())
}

// NodeHTML 返回 outer HTML
func NodeHTML(node *goquery.Selection) string {
	if node == nil {
		return ""
	}
	out, err := goquery.OuterHtml(node)
	if err != nil {
		return ""
	}
	return out
}

// NodeInnerHTML 返回 inner HTML
func NodeInnerHTML(node *goquery.Selection) string {
	if node == nil {
		return ""
	}
	inner, err := node.Html()
	if err != nil {
		return ""
	}
	return inner
}

// NodeAttr 按字段规格取内容：text/innerText 取文本，html/outerHTML 取 outer，
// innerHTML 取 inner，其余按属性名取
func NodeAttr(node *goquery.Selection, attr string) string {
	name := strings.TrimSpace(attr)
	if name == "" {
		name = "text"
	}
	switch name {
	case "text", "innerText":
		return NodeText(node)
	case "html", "outerHTML":
		return NodeHTML(node)
	case "innerHTML":
		return NodeInnerHTML(node)
	}
	if node == nil {
		return ""
	}
	if value, ok := node.Attr(name); ok {
		return value
	}
	return ""
}

// CollapseSpace 折叠连续空白为单个空格并去首尾
//
// strings.Fields 按 unicode.IsSpace 切分，覆盖 \t\n\v\f\r 与全角空格
func CollapseSpace(text string) string {
	fields := strings.Fields(text)
	return strings.Join(fields, " ")
}
