package main

// 桌面壳的「独立面板窗口」模式（评论窗 / 角色窗共用）。
//
// 启动方式：主窗口把 URL（含一次性登录票据）通过 --comments-window-url 或
// --live2d-window-url 传给同一个 desktop.exe，此时不再拉起后端、不接管托盘与
// 单实例锁，只渲染一个无边框、可置顶、可缩放的小窗。
//
// 为什么外层页面由壳自己提供：Wails v2 的 JS↔Go IPC 走同源 WebSocket
// （/wails/ipc），窗口一旦直接加载后端页面就再也拿不到 window.runtime。
// 因此壳用 assetserver 提供 xxx-window.html，再用 iframe 嵌后端页面。
//
// 两种窗口只有标题、初始尺寸、外层 html 与 WebView2 配置目录不同：票据在页面
// 里自举、置顶、关闭、右下角缩放这些逻辑完全一样，所以合成一份实现。新增第三
// 种面板（比如弹幕窗）只需要再写一份 spec + html。

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	windowsopts "github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"

	uiapp "zviewer/desktop/ui"
)

// panelSpec 描述一种独立面板窗口。
type panelSpec struct {
	title     string
	width     int
	height    int
	minWidth  int
	minHeight int
	// html 是 assetserver 里那个外壳页（含工具条与 iframe）
	html string
	// webviewDir 是独立的 WebView2 配置目录名：不与主窗口/另一种面板混用
	webviewDir string
	// windowClass 是 Win32 窗口类名（托盘唤醒、单实例判断都靠它区分）
	windowClass string
	// placeBottomRight 首帧是否贴到主屏右下角（角色窗要当"桌面挂件"，居中会
	// 正好压在播放器上）
	placeBottomRight bool
}

var (
	commentsPanelSpec = panelSpec{
		title:       "ZViewer · 评论区",
		width:       400,
		height:      640,
		minWidth:    220,
		minHeight:   160,
		html:        "comments-window.html",
		webviewDir:  "webview-comments",
		windowClass: "zviewerCommentsWindow",
	}
	live2DPanelSpec = panelSpec{
		title:       "ZViewer · 角色",
		width:       420,
		height:      560,
		minWidth:    200,
		minHeight:   160,
		html:        "live2d-window.html",
		webviewDir:  "webview-live2d",
		windowClass: "zviewerLive2DWindow",
		// 角色窗是个"屏幕挂件"：从右下角长出来最不容易挡住正在看的东西
		placeBottomRight: true,
	}
)

// PanelWindow 是绑定给 xxx-window.html 的对象（window.go.main.PanelWindow）。
//
// 两种面板共用同一个绑定名：外壳页里 `window.go.main.PanelWindow` 指的就是它，
// 换 html 不用换调用方式。
type PanelWindow struct {
	mu      sync.RWMutex
	ctx     context.Context
	pageURL string
	pinned  atomic.Bool
}

func (p *PanelWindow) getContext() context.Context {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.ctx
}

func (p *PanelWindow) setContext(ctx context.Context) {
	p.mu.Lock()
	p.ctx = ctx
	p.mu.Unlock()
}

// Info 返回 iframe 要加载的地址与当前置顶状态。
func (p *PanelWindow) Info() (map[string]any, error) {
	return map[string]any{
		"url":    p.pageURL,
		"pinned": p.pinned.Load(),
	}, nil
}

// SetPinned 切换窗口置顶。
func (p *PanelWindow) SetPinned(pinned bool) error {
	p.pinned.Store(pinned)
	if ctx := p.getContext(); ctx != nil {
		runtime.WindowSetAlwaysOnTop(ctx, pinned)
	}
	return nil
}

// Close 关闭面板窗口（只退出这个进程，不影响主窗口的后端）。
func (p *PanelWindow) Close() error {
	if ctx := p.getContext(); ctx != nil {
		runtime.Quit(ctx)
	}
	return nil
}

// show 把已有面板窗口唤到前台（同房间再次打开时复用当前进程）。
func (p *PanelWindow) show() {
	ctx := p.getContext()
	if ctx == nil {
		return
	}
	runtime.WindowUnminimise(ctx)
	runtime.WindowShow(ctx)
	runtime.WindowSetAlwaysOnTop(ctx, p.pinned.Load())
}

// panelInstanceID 按「面板种类 + 房间页面（去掉临时票据查询串）」生成单实例
// 标识：同一房间重复点击只唤出已有窗口，不同房间仍可各开一个窗口。
func panelInstanceID(spec panelSpec, pageURL string) string {
	key := strings.TrimSpace(pageURL)
	if parsed, err := url.Parse(key); err == nil && parsed.Scheme != "" && parsed.Host != "" {
		key = parsed.Scheme + "://" + parsed.Host + parsed.Path
	}
	sum := sha1.Sum([]byte(key))
	return "xyz.zviewer.desktop.panel." + spec.windowClass + "." + hex.EncodeToString(sum[:8])
}

// panelAssets 把根路径改写成专用外壳页，资源仍然走内嵌 ui。
func panelAssets(html string) func(http.Handler) http.Handler {
	target := "/" + html
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/" || r.URL.Path == "/index.html" {
				clone := r.Clone(r.Context())
				clone.URL.Path = target
				next.ServeHTTP(w, clone)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// placeBottomRight 把窗口摆到主屏右下角（留一点边距）。
//
// 只知道每块屏的尺寸、拿不到屏幕原点（Wails v2 的 Screen 没有 Position），
// 所以固定用主屏：多显示器下挂件会落在主屏上，而不是你当前看的那块。
// 取不到屏幕信息时保持默认居中，不报错。
func placeBottomRight(ctx context.Context, width, height int) {
	screens, err := runtime.ScreenGetAll(ctx)
	if err != nil {
		return
	}
	for _, screen := range screens {
		if !screen.IsPrimary {
			continue
		}
		sw, sh := screen.Size.Width, screen.Size.Height
		if sw <= 0 || sh <= 0 {
			return
		}
		x := sw - width - 48
		y := sh - height - 96
		if x < 0 {
			x = 0
		}
		if y < 0 {
			y = 0
		}
		runtime.WindowSetPosition(ctx, x, y)
		return
	}
}

// runPanelWindow 运行面板窗口模式，返回时进程结束。
func runPanelWindow(stateDir, pageURL string, spec panelSpec) {
	window := &PanelWindow{pageURL: pageURL}
	window.pinned.Store(true)

	appOptions := &options.App{
		Title:            spec.title,
		Width:            spec.width,
		Height:           spec.height,
		MinWidth:         spec.minWidth,
		MinHeight:        spec.minHeight,
		Frameless:        true,
		AlwaysOnTop:      true,
		BackgroundColour: &options.RGBA{R: 0, G: 0, B: 0, A: 0},
		AssetServer: &assetserver.Options{
			Assets:     uiapp.FS(),
			Middleware: panelAssets(spec.html),
		},
		Bind: []interface{}{window},
		OnStartup: func(ctx context.Context) {
			window.setContext(ctx)
			// Wails 在创建窗口时按 AlwaysOnTop 加 WS_EX_TOPMOST，实测有时不生效，
			// 这里显式再设一次（浮层必须压在其他窗口之上）。
			runtime.WindowSetAlwaysOnTop(ctx, true)
			if spec.placeBottomRight {
				// 优先用 Win32 工作区把窗口贴到当前/前台窗口所在显示器的右下角；
				// 取不到时退回 Wails 的主屏计算。
				if !placePanelBottomRight(spec.title, spec.width, spec.height) {
					placeBottomRight(ctx, spec.width, spec.height)
				}
			}
		},
		SingleInstanceLock: &options.SingleInstanceLock{
			UniqueId:               panelInstanceID(spec, pageURL),
			OnSecondInstanceLaunch: func(_ options.SecondInstanceData) { window.show() },
		},
		Windows: &windowsopts.Options{
			Theme:                windowsopts.SystemDefault,
			BackdropType:         windowsopts.None,
			WebviewIsTransparent: true,
			WindowIsTranslucent:  true,
			// frameless 默认仍带 Aero 阴影/圆角，浮层要彻底没有这些装饰
			DisableFramelessWindowDecorations: true,
			// 独立的 WebView2 配置目录：不与主窗口那份 cookie/缓存混用。
			WebviewUserDataPath: filepath.Join(stateDir, spec.webviewDir),
			WindowClassName:     spec.windowClass,
		},
	}
	if err := wails.Run(appOptions); err != nil && !errors.Is(err, context.Canceled) {
		fatalDialog(spec.title+"启动失败", err.Error())
	}
}
