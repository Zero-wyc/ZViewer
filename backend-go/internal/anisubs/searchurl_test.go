package anisubs

import (
	"net/url"
	"strings"
	"testing"
)

// AnimeGarden 模板里的 type 是中文、search 是 JSON 数组，只替换 {keyword} 会留下非法字符
func TestBuildProviderSearchURLEncodesTemplateLiterals(t *testing.T) {
	template := `https://garden.breadio.wiki/feed.xml?filter=[{"type":"动画","search":["{keyword}"]}]`
	got := buildProviderSearchURL(template, "动漫")

	if strings.ContainsAny(got, `"{}[]`) || strings.Contains(got, "动画") {
		t.Fatalf("URL 仍含未编码字符: %s", got)
	}
	// 已编码的关键词不能被二次编码
	if strings.Contains(got, "%25E5") {
		t.Fatalf("关键词被二次编码: %s", got)
	}
	parsed, err := url.Parse(got)
	if err != nil {
		t.Fatalf("生成的 URL 无法解析: %v", err)
	}
	if filter := parsed.Query().Get("filter"); filter != `[{"type":"动画","search":["动漫"]}]` {
		t.Fatalf("filter 还原错误: %q", filter)
	}
}

func TestBuildProviderSearchURLKeepsPlainKeyword(t *testing.T) {
	got := buildProviderSearchURL("https://example.com/search?wd={keyword}", "孤独 摇滚")
	if got != "https://example.com/search?wd=%E5%AD%A4%E7%8B%AC%20%E6%91%87%E6%BB%9A" {
		t.Fatalf("普通模板展开结果不对: %s", got)
	}
}
