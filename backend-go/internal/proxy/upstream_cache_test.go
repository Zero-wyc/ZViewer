package proxy

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestApplyResponseHeadersHLSNoStore 确认 HLS 清单按上游 Content-Type 判 no-store，
// 而不是只看 URL 后缀：Twitch 的子清单地址不含 .m3u8，按后缀会误缓存 5 分钟。
func TestApplyResponseHeadersHLSNoStore(t *testing.T) {
	cases := []struct {
		name        string
		contentType string
		wantNoStore bool
	}{
		{"HLS 清单", "application/vnd.apple.mpegurl", true},
		{"HLS 清单带 charset", "application/vnd.apple.mpegurl; charset=utf-8", true},
		{"mpegurl 大小写", "Application/VND.Apple.MPEGURL", true},
		{"普通分片", "application/octet-stream", false},
		{"TS 分片", "video/mp2t", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := &http.Response{Header: http.Header{"Content-Type": []string{tc.contentType}}}
			header := http.Header{}
			req := httptest.NewRequest(http.MethodGet, "/api/stream/proxy?url=x", nil)
			applyResponseHeaders(header, resp, req, "video/mp4", "private, max-age=300")
			got := header.Get("Cache-Control")
			if tc.wantNoStore {
				if !strings.Contains(got, "no-store") {
					t.Fatalf("HLS 清单应 no-store，得到 %q", got)
				}
				return
			}
			if strings.Contains(got, "no-store") {
				t.Fatalf("分片不该 no-store，得到 %q", got)
			}
		})
	}
}
