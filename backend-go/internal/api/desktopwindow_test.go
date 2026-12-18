package api

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 桌面独立窗口的准入判定与地址拼装是纯逻辑，这里把能力矩阵与回环地址两个分支都钉住
// 评论窗与角色窗共用同一实现，地址按 kind 逐个验，漏掉一种就会开错窗口
func TestDesktopWindowURL(t *testing.T) {
	// 造一个真实存在的壳程序占位文件，满足 os.Stat 检查
	fakeExe := filepath.Join(t.TempDir(), "ZViewer.exe")
	if err := os.WriteFile(fakeExe, []byte("stub"), 0o644); err != nil {
		t.Fatalf("准备占位程序失败: %v", err)
	}

	kinds := []struct {
		kind     desktopWindowKind
		wantPath string
	}{
		{commentsWindowKind, "/comments-window?"},
		{live2DWindowKind, "/live2d-window?"},
	}
	cases := []struct {
		name     string
		env      map[string]string
		wantBase string
	}{
		{
			name:     "HTTPS 模式走单独的回环 HTTP 端口",
			env:      map[string]string{"LOOPBACK_HTTP_PORT": "31000", "PORT": "3443", "HTTPS": "true"},
			wantBase: "http://127.0.0.1:31000/room/",
		},
		{
			name:     "HTTP 模式复用网页端口",
			env:      map[string]string{"LOOPBACK_HTTP_PORT": "", "PORT": "3999", "HTTPS": "false"},
			wantBase: "http://127.0.0.1:3999/room/",
		},
		{
			name:     "HTTPS 模式且没有回环端口时拒绝",
			env:      map[string]string{"LOOPBACK_HTTP_PORT": "", "PORT": "3443", "HTTPS": "true"},
			wantBase: "",
		},
	}

	for _, tc := range cases {
		for _, kd := range kinds {
			t.Run(tc.name+"/"+kd.kind.key, func(t *testing.T) {
				for key, value := range tc.env {
					t.Setenv(key, value)
				}
				server := &Server{}
				got := server.desktopWindowURL(kd.kind, "75tdPVyL", "access-1", "refresh-1")
				if tc.wantBase == "" {
					if got != "" {
						t.Fatalf("期望空地址，实际 %q", got)
					}
					return
				}
				if !strings.HasPrefix(got, tc.wantBase+"75tdPVyL"+kd.wantPath) {
					t.Fatalf("地址前缀不对: %q", got)
				}
				for _, want := range []string{"desktopWindow=1", "desktopToken=access-1", "desktopRefresh=refresh-1"} {
					if !strings.Contains(got, want) {
						t.Fatalf("地址缺少 %s: %q", want, got)
					}
				}
			})
		}
	}
}

// 壳按命令行开关分流，两种窗口的开关、路径、key 都不能相同
func TestDesktopWindowKindsAreDistinct(t *testing.T) {
	if commentsWindowKind.flag == live2DWindowKind.flag {
		t.Fatalf("两种窗口的壳开关相同: %s", commentsWindowKind.flag)
	}
	if commentsWindowKind.route == live2DWindowKind.route {
		t.Fatalf("两种窗口的页面路径相同: %s", commentsWindowKind.route)
	}
	if commentsWindowKind.key == live2DWindowKind.key {
		t.Fatalf("两种窗口的去重 key 相同: %s", commentsWindowKind.key)
	}
}

func TestResolveDesktopCapabilities(t *testing.T) {
	fakeExe := filepath.Join(t.TempDir(), "ZViewer.exe")
	if err := os.WriteFile(fakeExe, []byte("stub"), 0o644); err != nil {
		t.Fatalf("准备占位程序失败: %v", err)
	}

	local := httptest.NewRequest("GET", "/api/desktop/capabilities", nil)
	local.RemoteAddr = "127.0.0.1:54321"
	local.Host = "127.0.0.1:31000"
	remote := httptest.NewRequest("GET", "/api/desktop/capabilities", nil)
	remote.RemoteAddr = "203.0.113.9:54321"
	remote.Host = "127.0.0.1:31000"

	cases := []struct {
		name        string
		env         map[string]string
		req         *http.Request
		wantAvail   bool
		wantSame    bool
		wantReason  string
		reasonEmpty bool
	}{
		{
			name: "条件齐全时可开窗",
			env: map[string]string{
				"ZVIEWER_DESKTOP": "1", "ZVIEWER_DESKTOP_EXE": fakeExe,
				"LOOPBACK_HTTP_PORT": "31000", "HTTPS": "true",
			},
			req:       local,
			wantAvail: true,
			wantSame:  true,
		},
		{
			name: "非桌面托管",
			env: map[string]string{
				"ZVIEWER_DESKTOP": "", "ZVIEWER_DESKTOP_EXE": fakeExe,
				"LOOPBACK_HTTP_PORT": "31000",
			},
			req:        local,
			wantSame:   true,
			wantReason: "不是桌面客户端",
		},
		{
			name: "找不到壳程序",
			env: map[string]string{
				"ZVIEWER_DESKTOP": "1", "ZVIEWER_DESKTOP_EXE": filepath.Join(t.TempDir(), "missing.exe"),
				"LOOPBACK_HTTP_PORT": "31000",
			},
			req:        local,
			wantSame:   true,
			wantReason: "未找到桌面客户端程序",
		},
		{
			name: "没有回环地址",
			env: map[string]string{
				"ZVIEWER_DESKTOP": "1", "ZVIEWER_DESKTOP_EXE": fakeExe,
				"LOOPBACK_HTTP_PORT": "", "HTTPS": "true", "PORT": "3443",
			},
			req:        local,
			wantSame:   true,
			wantReason: "回环地址",
		},
		{
			name: "跨机访问",
			env: map[string]string{
				"ZVIEWER_DESKTOP": "1", "ZVIEWER_DESKTOP_EXE": fakeExe,
				"LOOPBACK_HTTP_PORT": "31000",
			},
			req:        remote,
			wantSame:   false,
			wantReason: "同一台设备",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// 先清空相关项，避免宿主机环境影响判定
			for _, k := range []string{"ZVIEWER_DESKTOP", "ZVIEWER_DESKTOP_EXE", "LOOPBACK_HTTP_PORT", "HTTPS", "PORT"} {
				t.Setenv(k, "")
			}
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			caps := resolveDesktopCapabilities(tc.req)
			if caps.Available != tc.wantAvail {
				t.Fatalf("available=%v，期望 %v（reason=%q）", caps.Available, tc.wantAvail, caps.Reason)
			}
			if caps.SameMachine != tc.wantSame {
				t.Fatalf("sameMachine=%v，期望 %v", caps.SameMachine, tc.wantSame)
			}
			if tc.wantReason != "" && !strings.Contains(caps.Reason, tc.wantReason) {
				t.Fatalf("reason=%q，期望包含 %q", caps.Reason, tc.wantReason)
			}
			if tc.wantAvail && caps.Reason != "" {
				t.Fatalf("可用时不该带 reason: %q", caps.Reason)
			}
		})
	}
}

func TestRequestFromLocalMachine(t *testing.T) {
	cases := []struct {
		name string
		addr string
		host string
		hdr  map[string]string
		want bool
	}{
		{name: "IPv4 回环直连", addr: "127.0.0.1:1234", host: "127.0.0.1:3333", want: true},
		{name: "IPv6 回环直连", addr: "[::1]:1234", host: "localhost:3333", want: true},
		{name: "公网直连", addr: "203.0.113.9:1234", host: "127.0.0.1:3333", want: false},
		{name: "隧道公网域名", addr: "127.0.0.1:1234", host: "demo-123.trycloudflare.com", want: false},
		{name: "隧道 CF-Connecting-IP", addr: "127.0.0.1:1234", host: "127.0.0.1:3333", hdr: map[string]string{"CF-Connecting-IP": "198.51.100.8"}, want: false},
		{name: "隧道 CF-Ray", addr: "127.0.0.1:1234", host: "localhost:3333", hdr: map[string]string{"CF-Ray": "abc-SIN"}, want: false},
		{name: "本地反代转发头", addr: "127.0.0.1:1234", host: "127.0.0.1:3333", hdr: map[string]string{"X-Forwarded-For": "198.51.100.8"}, want: false},
		{name: "非本机 Host", addr: "127.0.0.1:1234", host: "example.com", want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest("GET", "/", nil)
			req.RemoteAddr = tc.addr
			req.Host = tc.host
			for key, value := range tc.hdr {
				req.Header.Set(key, value)
			}
			if got := requestFromLocalMachine(req); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestClientIPTrustsForwardedOnlyFromLocalProxy(t *testing.T) {
	public := httptest.NewRequest("GET", "/", nil)
	public.RemoteAddr = "203.0.113.9:4321"
	public.Header.Set("X-Forwarded-For", "198.51.100.1")
	public.Header.Set("CF-Connecting-IP", "198.51.100.2")
	if got := clientIP(public); got != "203.0.113.9" {
		t.Fatalf("公网直连伪造转发头被信任: %q", got)
	}

	tunnel := httptest.NewRequest("GET", "/", nil)
	tunnel.RemoteAddr = "127.0.0.1:4321"
	tunnel.Header.Set("X-Forwarded-For", "198.51.100.2, 198.51.100.1")
	tunnel.Header.Set("CF-Connecting-IP", "198.51.100.9")
	if got := clientIP(tunnel); got != "198.51.100.9" {
		t.Fatalf("隧道请求未优先取 CF-Connecting-IP: %q", got)
	}

	localProxy := httptest.NewRequest("GET", "/", nil)
	localProxy.RemoteAddr = "127.0.0.1:4321"
	localProxy.Header.Set("X-Forwarded-For", "198.51.100.2, 10.0.0.1")
	if got := clientIP(localProxy); got != "198.51.100.2" {
		t.Fatalf("本地反代 XFF 第一跳取值错误: %q", got)
	}
}
