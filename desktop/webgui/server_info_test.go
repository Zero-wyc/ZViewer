package webgui

import (
	"net"
	"strconv"
	"strings"
	"testing"
)

// 网页端地址列表必须跟随自身协议：HTTPS 控制台不能给出 http:// 链接
// （浏览器会把它当另一个源，登录 Cookie 与内嵌页面都会错位）。
func TestBuildURLsUsesScheme(t *testing.T) {
	httpsURLs := buildURLs("https", "127.0.0.1", 3332)
	if len(httpsURLs) != 1 || httpsURLs[0] != "https://127.0.0.1:3332" {
		t.Fatalf("回环 HTTPS 地址不对：%v", httpsURLs)
	}
	httpURLs := buildURLs("http", "127.0.0.1", 3332)
	if len(httpURLs) != 1 || httpURLs[0] != "http://127.0.0.1:3332" {
		t.Fatalf("回环 HTTP 地址不对：%v", httpURLs)
	}
}

// 回环监听只给一条地址；指定具体网卡时给出该网卡一条。
func TestBuildURLsLoopbackAndBind(t *testing.T) {
	if urls := buildURLs("http", "::1", 3332); len(urls) != 1 {
		t.Fatalf("IPv6 回环应只有一条地址：%v", urls)
	}
	urls := buildURLs("http", "192.168.1.5", 4000)
	if len(urls) != 2 || urls[1] != "http://192.168.1.5:4000" {
		t.Fatalf("指定网卡应给出回环 + 该网卡两条：%v", urls)
	}
}

// New 必须把 Port<=0 归一成默认端口，否则 Start 会去 bind 一个随机端口，
// 界面上「端口 N」就和实际监听对不上。
func TestNewDefaultsPort(t *testing.T) {
	if got := normalizePort(0); got != DefaultPort {
		t.Fatalf("Port=0 应回落到 %d，实际 %d", DefaultPort, got)
	}
	if got := normalizePort(-1); got != DefaultPort {
		t.Fatalf("负数端口应回落到 %d，实际 %d", DefaultPort, got)
	}
	if got := normalizePort(4000); got != 4000 {
		t.Fatalf("显式端口应保留，实际 %d", got)
	}
}

// webguiInfo 的 bind 必须用实际端口拼接，且 host:port 可被 net.SplitHostPort 解析。
func TestWebguiInfoBindUsesActualPort(t *testing.T) {
	s := &Server{cfg: Config{Bind: "0.0.0.0", Port: 3332}, port: 40123}
	info := s.webguiInfo()
	port, ok := info["port"].(int)
	if !ok || port != 40123 {
		t.Fatalf("port 应取实际监听端口，实际 %v", info["port"])
	}
	bind, _ := info["bind"].(string)
	host, portText, err := net.SplitHostPort(bind)
	if err != nil {
		t.Fatalf("bind 不是合法 host:port：%q", bind)
	}
	if host != "0.0.0.0" || portText != strconv.Itoa(40123) {
		t.Fatalf("bind 应带上实际端口：%q", bind)
	}
	if info["available"] != true {
		t.Fatalf("已在监听的实例应报告 available=true")
	}
	if !strings.HasPrefix(info["scheme"].(string), "http") {
		t.Fatalf("scheme 不对：%v", info["scheme"])
	}
}
