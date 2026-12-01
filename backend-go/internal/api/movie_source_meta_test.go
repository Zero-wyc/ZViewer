package api

import (
	"strings"
	"testing"
)

func TestSourceMetaOrNullHghub(t *testing.T) {
	raw := `{"kind":"hghub","plugin":"aowu","mediaId":"123","episodeId":"1"}`
	got := string(sourceMetaOrNull(&raw))
	if got == "null" {
		t.Fatal("hghub 的 sourceMeta 用 plugin 定位，不应被 DTO 清空")
	}
	if !strings.Contains(got, `"plugin":"aowu"`) {
		t.Fatalf("sourceMeta 被改写：%s", got)
	}
}

func TestSourceMetaOrNullStillRejectsInvalid(t *testing.T) {
	cases := []string{
		`{"kind":"hghub"}`,                 // 缺 plugin
		`{"kind":"hghub","plugin":"   "}`,  // plugin 为空
		`{"kind":"other","plugin":"aowu"}`, // 非 hghub 又缺 sourceId
		`{"sourceId":"ok"}`,                // 带 sourceId，应放行
	}
	for _, raw := range cases {
		got := string(sourceMetaOrNull(&raw))
		if strings.Contains(raw, `"sourceId":"ok"`) {
			if got == "null" {
				t.Errorf("带 sourceId 的 meta 不该被清空：%s", raw)
			}
			continue
		}
		if got != "null" {
			t.Errorf("无效 meta 应变成 null，实际 %s（输入 %s）", got, raw)
		}
	}
}
