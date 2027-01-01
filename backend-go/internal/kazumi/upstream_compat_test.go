package kazumi

import (
	"context"
	"net/url"
	"strings"
	"testing"
)

func TestFetchRuleSkipsDeprecatedAndUnsupportedLevel(t *testing.T) {
	withStubHTTP(t, map[string]string{
		"rules.example.com/deprecated.json": `{"name":"old","baseURL":"https://a.example/","searchURL":"https://a.example/s?wd=@keyword","deprecated":true}`,
		"rules.example.com/future.json":     `{"name":"new","baseURL":"https://b.example/","searchURL":"https://b.example/s?wd=@keyword","api":"99"}`,
		"rules.example.com/level10.json":    `{"name":"cur","baseURL":"https://c.example/","searchURL":"https://c.example/s?wd=@keyword","api":"10"}`,
	})

	if _, err := fetchRule(context.Background(), "https://rules.example.com/deprecated.json"); err == nil {
		t.Fatal("deprecated 规则应被跳过")
	}
	if _, err := fetchRule(context.Background(), "https://rules.example.com/future.json"); err == nil {
		t.Fatal("apiLevel 超出版本的规则应被跳过")
	}
	if _, err := fetchRule(context.Background(), "https://rules.example.com/level10.json"); err != nil {
		t.Fatalf("apiLevel 10 的规则应可加载: %v", err)
	}
}

func TestDetectCaptchaChallenge(t *testing.T) {
	const markup = `<html><body><form action="/captcha/verify"><img src="/captcha.png"></form></body></html>`

	cases := []struct {
		name   string
		config *AntiCrawlerConfig
		want   bool
	}{
		{name: "未启用", config: &AntiCrawlerConfig{Enabled: false, CaptchaDetectType: 2, CaptchaDetectValue: "captcha/verify"}, want: false},
		{name: "文本命中", config: &AntiCrawlerConfig{Enabled: true, CaptchaDetectType: 2, CaptchaDetectValue: "captcha/verify"}, want: true},
		{name: "文本未命中", config: &AntiCrawlerConfig{Enabled: true, CaptchaDetectType: 2, CaptchaDetectValue: "not there"}, want: false},
		{name: "正则命中", config: &AntiCrawlerConfig{Enabled: true, CaptchaDetectType: 3, CaptchaDetectValue: `action=['"]/captcha/verify`}, want: true},
		{name: "XPath 命中", config: &AntiCrawlerConfig{Enabled: true, CaptchaDetectType: 1, CaptchaDetectValue: `//form[contains(@action,'/captcha/verify')]`}, want: true},
		{name: "XPath 未命中", config: &AntiCrawlerConfig{Enabled: true, CaptchaDetectType: 1, CaptchaDetectValue: `//form[@id='nope']`}, want: false},
		{name: "回落到图片/按钮选择器", config: &AntiCrawlerConfig{Enabled: true, CaptchaDetectType: 1, CaptchaImage: `//img[@src='/captcha.png']`}, want: true},
	}
	for _, item := range cases {
		if got := detectCaptchaChallenge(markup, item.config); got != item.want {
			t.Errorf("%s: 得到 %v，期望 %v", item.name, got, item.want)
		}
	}
}

func TestXPathSearchUsesPostForm(t *testing.T) {
	stub := withStubHTTP(t, map[string]string{
		"site.example/search": `<div class="item"><a href="/play/1">番剧A</a></div>`,
	})
	rule := &Rule{
		Name:         "假站",
		BaseURL:      "https://site.example/",
		SearchURL:    "https://site.example/search?wd=@keyword&page=1",
		UsePost:      true,
		SearchList:   `//div[@class='item']`,
		SearchName:   `.//a`,
		SearchResult: `.//a`,
	}
	provider := newProvider("kazumi_0", rule)
	results, err := provider.Search(context.Background(), "孤独 摇滚")
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(results) != 1 || results[0].Title != "番剧A" || results[0].ID != "https://site.example/play/1" {
		t.Fatalf("搜索结果 = %+v", results)
	}
	if got := stub.query["site.example/search"]; got != "" {
		t.Errorf("POST 请求不该带 query，得到 %q", got)
	}
	values, err := url.ParseQuery(stub.body["site.example/search"])
	if err != nil {
		t.Fatalf("表单解析失败: %v", err)
	}
	if values.Get("wd") != "孤独 摇滚" || values.Get("page") != "1" {
		t.Errorf("表单内容 = %v", values)
	}
}

func TestXPathSearchDetectsCaptchaPage(t *testing.T) {
	withStubHTTP(t, map[string]string{
		"site.example/search": `<html><body><form action="/captcha/verify"></form></body></html>`,
	})
	rule := &Rule{
		Name:         "风控站",
		BaseURL:      "https://site.example/",
		SearchURL:    "https://site.example/search?wd=@keyword",
		SearchList:   `//div`,
		SearchName:   `.//a`,
		SearchResult: `.//a`,
		AntiCrawlerConfig: &AntiCrawlerConfig{
			Enabled:            true,
			CaptchaDetectType:  1,
			CaptchaDetectValue: `//form[contains(@action,'/captcha/verify')]`,
		},
	}
	provider := newProvider("kazumi_0", rule)
	_, err := provider.Search(context.Background(), "动漫")
	if err == nil || !strings.Contains(err.Error(), "人机验证") {
		t.Fatalf("验证页应返回人机验证错误，得到 %v", err)
	}
}
