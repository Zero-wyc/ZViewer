package netproxy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestIsTwitchCDNSuffixes(t *testing.T) {
	cases := map[string]bool{
		"usher.ttvnw.net":                  true,
		"video-weaver.sin01.hls.ttvnw.net": true,
		"d2nvs31859zcd8.cloudfront.net":    false,
		"static-cdn.jtvnw.net":             true,
		"vod-secure.twitch.tv":             true,
		"twitch.tv":                        true,
		"nottwitch.tv.example.com":         false,
		"example.org":                      false,
		"":                                 false,
	}
	for host, want := range cases {
		if got := IsTwitchCDN(host); got != want {
			t.Errorf("IsTwitchCDN(%q)=%v want=%v", host, got, want)
		}
	}
}

func TestRememberTwitchCDNLearnsCloudFrontDistribution(t *testing.T) {
	ForgetTwitchCDN()
	defer ForgetTwitchCDN()

	// 往期直播的分片主机不在 twitch 后缀里，必须靠清单学习
	const host = "d2nvs31859zcd8.cloudfront.net"
	if IsTwitchCDN(host) {
		t.Fatal("学习前不该命中")
	}
	RememberTwitchCDN(host)
	if !IsTwitchCDN(host) {
		t.Fatal("登记后应命中")
	}
	// 大小写与端口容错：调用方只传主机名，这里仍做归一
	RememberTwitchCDN("D2NVS31859ZCD8.CloudFront.NET")
	if !IsTwitchCDN(host) {
		t.Fatal("登记不应被大小写影响")
	}
}

func TestCollectCDNHosts(t *testing.T) {
	ForgetTwitchCDN()
	defer ForgetTwitchCDN()

	manifest := "#EXTM3U\n" +
		"#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1280x720\n" +
		"https://d1m7jfoe9zdc1j.cloudfront.net/abc/720p30/index-dvr.m3u8\n" +
		"#EXT-X-KEY:METHOD=AES-128,URI=\"https://vod-secure.twitch.tv/key.bin\"\n" +
		"#EXT-X-MAP:URI=\"https://d1m7jfoe9zdc1j.cloudfront.net/abc/init.mp4\"\n"
	CollectCDNHosts(manifest)

	if !IsTwitchCDN("d1m7jfoe9zdc1j.cloudfront.net") {
		t.Error("裸 URI 行里的主机应被登记")
	}
	if !IsTwitchCDN("vod-secure.twitch.tv") {
		t.Error("URI 属性里的主机应被登记")
	}
}

func TestRememberTwitchCDNHostLimit(t *testing.T) {
	ForgetTwitchCDN()
	defer ForgetTwitchCDN()

	// 超过上限后不再增长，避免异常清单把内存撑大
	for i := 0; i <= learnedCDNHostLimit+10; i++ {
		RememberTwitchCDN(hostName(i))
	}
	if got := len(KnownTwitchCDNHosts()); got != learnedCDNHostLimit {
		t.Fatalf("学习表长度=%d want=%d", got, learnedCDNHostLimit)
	}
}

func hostName(i int) string {
	return "cdn" + itoa(i) + ".example.net"
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	var buf [12]byte
	pos := len(buf)
	for v > 0 {
		pos--
		buf[pos] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[pos:])
}

// startDoHStub 启动一个返回固定 A 记录的 DoH 桩服务。
func startDoHStub(t *testing.T, ips []string, status int) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		type answer struct {
			Type int    `json:"type"`
			Data string `json:"data"`
		}
		out := struct {
			Status int      `json:"Status"`
			Answer []answer `json:"Answer"`
		}{Status: 0}
		for _, ip := range ips {
			out.Answer = append(out.Answer, answer{Type: 1, Data: ip})
		}
		w.Header().Set("Content-Type", "application/dns-json")
		_ = json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(srv.Close)
	return srv
}

const testDoHHost = "doh-merge-probe.cloudfront.net"

// withDoHEndpoints 临时替换端点列表，测试结束还原并清缓存。
func withDoHEndpoints(t *testing.T, endpoints ...string) {
	t.Helper()
	saved := cdnDoHEndpoints
	cdnDoHEndpoints = endpoints
	t.Cleanup(func() {
		cdnDoHEndpoints = saved
		cdnDoHCache.Delete(testDoHHost)
	})
}

// TestResolveCDNAllMergesAllEndpoints 锁定「多端点合并」：单一端点可能整批
// 不可用，另一端点才有可用地址（实测 doh.pub 全 RST / alidns 可用）。
func TestResolveCDNAllMergesAllEndpoints(t *testing.T) {
	pub := startDoHStub(t, []string{"18.65.59.191", "18.65.59.23"}, http.StatusOK)
	ali := startDoHStub(t, []string{"143.204.178.185", "18.65.59.191"}, http.StatusOK)
	withDoHEndpoints(t, pub.URL, ali.URL)

	ips, err := ResolveCDNAll(context.Background(), testDoHHost)
	if err != nil {
		t.Fatalf("ResolveCDNAll 失败: %v", err)
	}
	want := []string{"18.65.59.191", "143.204.178.185", "18.65.59.23"}
	if len(ips) != len(want) {
		t.Fatalf("ips=%v want=%v（交错合并 + 去重）", ips, want)
	}
	for i := range want {
		if ips[i] != want[i] {
			t.Fatalf("ips=%v want=%v", ips, want)
		}
	}
}

// TestResolveCDNAllSurvivesOneEndpointFailure 单个端点故障不能拖垮解析。
func TestResolveCDNAllSurvivesOneEndpointFailure(t *testing.T) {
	down := startDoHStub(t, nil, http.StatusInternalServerError)
	ali := startDoHStub(t, []string{"143.204.178.144", "143.204.178.10"}, http.StatusOK)
	withDoHEndpoints(t, down.URL, ali.URL)

	ips, err := ResolveCDNAll(context.Background(), testDoHHost)
	if err != nil {
		t.Fatalf("单端点故障不应导致失败: %v", err)
	}
	if len(ips) != 2 || ips[0] != "143.204.178.144" {
		t.Fatalf("ips=%v 期望仅剩可用端点的地址", ips)
	}
}

// TestResolveCDNAllAllEndpointsEmpty 全部端点无结果时必须报错，
// 而不是返回空列表让调用方误判。
func TestResolveCDNAllAllEndpointsEmpty(t *testing.T) {
	a := startDoHStub(t, nil, http.StatusOK)
	b := startDoHStub(t, nil, http.StatusInternalServerError)
	withDoHEndpoints(t, a.URL, b.URL)

	if _, err := ResolveCDNAll(context.Background(), testDoHHost); err == nil {
		t.Fatal("全部端点无结果时应返回错误")
	}
}
