package api

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"zviewer/backend/internal/hghub"
)

// 错误码到 HTTP 状态的映射是前端分流的依据：code 丢了，界面就只能显示
// 一句「失败」，用户不知道该去登录、换源还是重试。
func TestHghubFailMapsStatusAndCode(t *testing.T) {
	cases := []struct {
		code   string
		status int
	}{
		{hghub.CodeInvalidArgument, http.StatusBadRequest},
		{hghub.CodeUnsupported, http.StatusBadRequest},
		{hghub.CodeNotFound, http.StatusNotFound},
		{hghub.CodeContentLocked, http.StatusForbidden},
		{hghub.CodeAuthRequired, http.StatusUnauthorized},
		{hghub.CodeTimeout, http.StatusGatewayTimeout},
		{hghub.CodeInternal, http.StatusInternalServerError},
		// 网络类错误统一 502：这是上游的问题，不是本机故障
		{hghub.CodeNetwork, http.StatusBadGateway},
		{hghub.CodeUpstreamChanged, http.StatusBadGateway},
	}

	for _, testCase := range cases {
		recorder := httptest.NewRecorder()
		hghubFail(recorder, &hghub.Error{Code: testCase.code, Message: "出错了"})
		if recorder.Code != testCase.status {
			t.Fatalf("%s：状态码 %d，期望 %d", testCase.code, recorder.Code, testCase.status)
		}
		body := recorder.Body.String()
		if !containsAll(body, `"code":"`+testCase.code+`"`, "出错了") {
			t.Fatalf("%s：响应体缺 code 或文案：%s", testCase.code, body)
		}
	}

	// 非插件错误：仍要给出 502 + 原文，不能静默 200。
	recorder := httptest.NewRecorder()
	hghubFail(recorder, errors.New("未知失败"))
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("普通错误状态码 %d", recorder.Code)
	}
}

// 插件列表里的相对地址以列表自身地址为基准解析；绝对地址原样保留。
func TestResolveImportURL(t *testing.T) {
	base := "https://cdn.example.com/plugins/manifest.json"
	cases := map[string]string{
		"demo.js":                    "https://cdn.example.com/plugins/demo.js",
		"./sub/demo.js":              "https://cdn.example.com/plugins/sub/demo.js",
		"https://other.example/x.js": "https://other.example/x.js",
		"":                           "",
	}
	for ref, want := range cases {
		if got := resolveImportURL(base, ref); got != want {
			t.Fatalf("%q → %q，期望 %q", ref, got, want)
		}
	}

	// 没有基准地址时，相对地址无法定位，必须返回空串而不是拼出畸形 URL。
	if got := resolveImportURL("", "demo.js"); got != "" {
		t.Fatalf("无基准地址时应返回空串，实际 %q", got)
	}
}

// containsAll 判断文本里是否同时包含所有片段。
func containsAll(text string, fragments ...string) bool {
	for _, fragment := range fragments {
		if !contains(text, fragment) {
			return false
		}
	}
	return true
}

// contains 等价 strings.Contains（单独抽出来便于测试里复用）。
func contains(text, fragment string) bool {
	if len(fragment) == 0 {
		return true
	}
	for index := 0; index+len(fragment) <= len(text); index++ {
		if text[index:index+len(fragment)] == fragment {
			return true
		}
	}
	return false
}

// 保底：错误对象带 code 时 Error() 仍应是可读文案（日志与界面都用它）。
func TestHghubErrorMessage(t *testing.T) {
	if got := (&hghub.Error{Code: hghub.CodeNotFound}).Error(); got != hghub.CodeNotFound {
		t.Fatalf("空文案时应回退到 code，实际 %q", got)
	}
	withMessage := &hghub.Error{Code: hghub.CodeNotFound, Message: "插件未安装"}
	if got := withMessage.Error(); got != "插件未安装" {
		t.Fatalf("应返回文案，实际 %q", got)
	}
	_ = fmt.Sprintf("%v", withMessage)
}
