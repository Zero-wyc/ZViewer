package hghub

import (
	"strings"
	"testing"

	"github.com/dop251/goja"
)

// 插件里大量使用逗号分组选择器（如 ".a, .b"），select/first 不能只按单个选择器解析
func TestHTMLSelectSupportsSelectorGroups(t *testing.T) {
	vm := goja.New()
	target := vm.NewObject()
	newHTMLHost(vm).install(target)
	if err := vm.Set("hg", target); err != nil {
		t.Fatalf("绑定 hg 失败: %v", err)
	}

	value, err := vm.RunString(`
		const doc = hg.html.parse('<ul><li class="a">1</li><li class="b">2</li><li class="c">3</li></ul>');
		const list = doc.select('.a, .b');
		const first = doc.first('.b, .c');
		JSON.stringify({
			count: list.length,
			texts: list.map(function (node) { return node.text(); }),
			first: first ? first.text() : '',
		});
	`)
	if err != nil {
		t.Fatalf("分组选择器执行失败: %v", err)
	}
	got := value.String()
	if !strings.Contains(got, `"count":2`) || !strings.Contains(got, `"texts":["1","2"]`) || !strings.Contains(got, `"first":"2"`) {
		t.Fatalf("分组选择器结果不对: %s", got)
	}
}
