package anisubs

import "testing"

// 官方 css1 的 API 型源：id 是数字，且详情地址要靠 linkTemplate 拼。
// 旧代码把 id 硬断言成 string（整源 0 结果），也没实现 linkTemplate（详情页 404）。
func TestParseSearchResultsJSONPathNumericIDAndTemplate(t *testing.T) {
	cases := []struct {
		name      string
		body      string
		baseURL   string
		searchURL string
		namesPath string
		linksPath string
		template  string
		wantURL   string
	}{
		{
			name:      "2k动漫",
			body:      `{"list":[{"id":817,"name":"孤独摇滚！"}]}`,
			searchURL: "https://www.mutefun.tv/index.php/ajax/suggest?mid=1&wd=x",
			namesPath: "$.list[*].name",
			linksPath: "$.list[*].id",
			template:  "/voddetail/{value}.html",
			wantURL:   "https://www.mutefun.tv/voddetail/817.html",
		},
		{
			name:      "路漫漫",
			body:      `{"list":[{"id":5304,"name":"孤独摇滚！"}]}`,
			baseURL:   "https://www.lmm22.com",
			searchURL: "https://www.lmm22.com/index.php/ajax/suggest?mid=1&wd=x",
			namesPath: "$.list[*].name",
			linksPath: "$.list[*].id",
			template:  "/index.php/vod/detail/id/{value}.html",
			wantURL:   "https://www.lmm22.com/index.php/vod/detail/id/5304.html",
		},
		{
			name:      "Anime7字符串id",
			body:      `{"list":[{"id":"8965","name":"孤独摇滚！"}]}`,
			searchURL: "https://anime7.top/index.php/ajax/suggest?mid=1&wd=x",
			namesPath: "$.list[*].name",
			linksPath: "$.list[*].id",
			template:  "/vod-detail/{value}/",
			wantURL:   "https://anime7.top/vod-detail/8965/",
		},
		{
			name:      "girigiri",
			body:      `{"info":{"rows":[{"vod_id":26538,"vod_name":"孤独摇滚！"}]}}`,
			baseURL:   "https://bg.girigirilove.com",
			searchURL: "https://m3u8.girigirilove.com/api.php/Vod/get_list?offset=0&limit=24&vod_name=x",
			namesPath: "$.info.rows[*].vod_name",
			linksPath: "$.info.rows[*].vod_id",
			template:  "/GV{value}/",
			wantURL:   "https://bg.girigirilove.com/GV26538/",
		},
	}

	for _, item := range cases {
		t.Run(item.name, func(t *testing.T) {
			config := &SearchConfig{
				RawBaseURL:      item.baseURL,
				SubjectFormatID: "json-path-indexed",
				SelectorSubjectFormatJSONPathIndexed: &SubjectFormatJSONPathIndexed{
					SelectNames:  item.namesPath,
					SelectLinks:  item.linksPath,
					LinkTemplate: item.template,
				},
			}
			results, err := ParseSearchResults(item.body, config, item.searchURL)
			if err != nil {
				t.Fatalf("解析失败: %v", err)
			}
			if len(results) != 1 {
				t.Fatalf("结果条数 = %d，期望 1：%+v", len(results), results)
			}
			if results[0].Title != "孤独摇滚！" {
				t.Errorf("标题 = %q", results[0].Title)
			}
			if results[0].URL != item.wantURL {
				t.Errorf("详情地址 = %q，期望 %q", results[0].URL, item.wantURL)
			}
		})
	}
}

// 没有模板时数字 id 也要保留（旧代码会整条丢掉）。
func TestParseSearchResultsJSONPathNumericIDWithoutTemplate(t *testing.T) {
	config := &SearchConfig{
		SubjectFormatID: "json-path-indexed",
		SelectorSubjectFormatJSONPathIndexed: &SubjectFormatJSONPathIndexed{
			SelectNames: "$.list[*].name",
			SelectLinks: "$.list[*].id",
		},
	}
	results, err := ParseSearchResults(`{"list":[{"id":817,"name":"A"}]}`, config, "https://a.example.com/search")
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if len(results) != 1 || results[0].URL != "https://a.example.com/817" {
		t.Fatalf("结果 = %+v", results)
	}
}

// 已经给完整地址的值不应该被模板二次拼接。
func TestParseSearchResultsJSONPathAbsoluteLinkSkipsTemplate(t *testing.T) {
	config := &SearchConfig{
		SubjectFormatID: "json-path-indexed",
		SelectorSubjectFormatJSONPathIndexed: &SubjectFormatJSONPathIndexed{
			SelectNames:  "$.list[*].name",
			SelectLinks:  "$.list[*].id",
			LinkTemplate: "/voddetail/{value}.html",
		},
	}
	results, err := ParseSearchResults(`{"list":[{"id":"https://other.example.com/v/1","name":"A"}]}`, config, "https://a.example.com/search")
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if len(results) != 1 || results[0].URL != "https://other.example.com/v/1" {
		t.Fatalf("结果 = %+v", results)
	}
}
