package main

// 桌面壳：把不依赖 GUI 框架的控制台核心（console.Console）嵌进 Wails 窗口。
//
// 托盘、系统对话框、更新脚本、注册表开机启动这些桌面专属能力由本文件实现
// （console.Host）；其余命令分发、爬虫桥接、配置导入导出都在 console 包里，
// Linux 网页端（cmd/zviewer-webgui）复用同一份实现。
//
// 同一个进程里还会起一份 HTTP 网页端（webgui.Server，默认 3332）：桌面窗口
// 与浏览器共享同一份控制台状态，事件同时推给 Wails 与 SSE 客户端。

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"
	"zviewer/desktop/console"
	"zviewer/desktop/controller"
	uiapp "zviewer/desktop/ui"
	"zviewer/desktop/webgui"
)

// maxPickedFileBytes 限制网页/桌面导入时一次读入的文件大小，避免把界面拖死。
const maxPickedFileBytes = 16 << 20

// App 是绑定给前端的对象（window.go.main.App）。
type App struct {
	ctx    context.Context
	core   *console.Console
	web    *webgui.Server
	webErr string
	// webStarting 标记网页端正在起（监听可能有几百毫秒）：界面据此显示「启动中」
	// 而不是把「还没起来」误报成「端口可能被占用」。
	webStarting atomic.Bool
	tray        *trayIcon
	// quitState 是退出流程状态机：只有清理全部完成（quitReady）后才允许
	// Wails 真正关闭窗口，避免清理中途再次点关闭把进程提前杀掉。
	quitState   atomic.Int32
	quitNotice  sync.Once
	cleanupOnce sync.Once
	roomAudio   shareAudioState
	// darkTheme 记录页面当前主题：Windows 10 的亚克力着色要跟着它走。
	darkTheme atomic.Bool
	// captureStream 是原生画面采集的回环 WebSocket 帧服务（见 capture_stream.go）。
	captureStream captureStream
	// stateDir 是壳的状态目录：共享诊断日志写在它下面的 logs/ 里（见 share_diag.go）。
	stateDir string
	// muteEvents 让测试在 Wails 生命周期之外跑采集时不触发 EventsEmit
	// （没有真实 ctx 时 Wails 会直接终止进程）。
	muteEvents bool
}

// ScreenShareSources 返回本机可选的屏幕/窗口共享源。
func (a *App) ScreenShareSources() ([]map[string]any, error) {
	return enumerateScreenShareSources()
}

// ---------------------------------------------------------------- 生命周期

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	// 按配置再应用一次材质：Wails 自带的 BackdropType 只在 Win11 22H2+ 生效，
	// Win10 要走 SetWindowCompositionAttribute，云母在 Win10 上还得降级成亚克力。
	if cfg := a.core.Ctrl().Snapshot().Config; cfg.WindowBackdrop != "" {
		applyBackdrop(cfg.WindowBackdrop, a.darkTheme.Load())
	}
	a.tray = newTray(a)
	// 画面帧服务先于网页端起：子页面加载后可能立刻申请原生画面。
	a.captureStream.start()
	a.startWebGUI()
	go a.core.StartBackground()
}

// startWebGUI 在桌面进程里同时起网页端。端口被占用等失败只记日志：
// 桌面窗口本身不依赖网页端，网页端也不依赖后端服务是否启动。
func (a *App) startWebGUI() {
	a.webStarting.Store(true)
	defer a.webStarting.Store(false)
	server, err := webgui.New(webgui.Config{
		Console:  a.core,
		UI:       uiapp.FS(),
		StateDir: a.core.StateDir(),
		Version:  a.core.Version(),
		Bind:     envString("ZVIEWER_WEB_BIND", ""),
		Port:     envInt("ZVIEWER_WEB_PORT", 0),
	})
	if err != nil {
		a.webErr = err.Error()
		a.core.Ctrl().Log("网页端初始化失败："+err.Error(), "console", "ERROR")
		return
	}
	if err := server.Start(); err != nil {
		a.webErr = err.Error()
		a.core.Ctrl().Log("网页端未启动（不影响桌面控制台）："+err.Error(), "console", "WARN")
		return
	}
	a.web = server
	a.core.Ctrl().Log("GUI 网页端已启动："+strings.Join(server.URLs(), " "), "console", "INFO")
}

// assetMiddleware 让 WebView 里的验证页 / 网页内登录弹窗走同源反代。
//
// Wails 的资源服务只认内嵌文件；/api/crawler/challenge/ 必须转给控制台，
// 弹窗 iframe 才能用相对地址加载、并让 Cookie 落在 wails.localhost 这一侧。
func (a *App) assetMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/crawler/challenge/") {
			a.core.ServeCrawlerProxy(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

const (
	// quitStateIdle 正常运行；quitStateStopping 正在清理受管服务与资源；
	// quitStateReady 清理完成，可以放行 Wails 关闭窗口。
	quitStateIdle int32 = iota
	quitStateStopping
	quitStateReady
)

// quitTimeout 是退出时等待在途启停操作 + 停止受管进程的总预算。
// 旧实现先在 quit() 里等 60 秒、ShutdownManaged 里又等 60 秒，一旦
// 有操作卡住要串行拖满两分钟；这里只保留一层等待。
const quitTimeout = 60 * time.Second

func (a *App) beforeClose(ctx context.Context) bool {
	switch a.quitState.Load() {
	case quitStateReady:
		return false
	case quitStateStopping:
		// 清理尚未完成：拦住二次关闭，避免窗口先消失、服务却还没停完。
		a.quitNotice.Do(func() {
			if a.tray != nil {
				a.tray.balloon("ZViewer 正在退出", "正在停止受管服务，请稍候…")
			}
		})
		return true
	}
	a.requestClose()
	return true
}

func (a *App) shutdown(ctx context.Context) {
	// Wails 真正关闭窗口时兜底再收一次：正常途径 quit() 已清理完（Once 幂等），
	// 系统注销/关机直接触发 OnShutdown 时也能回收子进程并移除托盘图标。
	a.cleanup()
}

// requestClose 处理窗口关闭（窗口栏关闭按钮 / Alt+F4 / 系统关闭）。
// 关闭窗口只隐藏到托盘，不退出 GUI，也不停止受管服务——小白启动进行中同样保持后台运行；
// 真正退出只走托盘菜单「退出并停止受管服务」或更新流程里的 quit()。
func (a *App) requestClose() {
	if a.quitState.Load() != quitStateIdle {
		return
	}
	if a.tray != nil {
		runtime.WindowHide(a.ctx)
		if a.core.Ctrl().Snapshot().QuickStart.Active {
			a.tray.balloon("ZViewer 已隐藏到托盘", "小白启动仍在后台运行，点击托盘图标可重新打开窗口。")
		}
		return
	}
	// 托盘不可用时隐藏窗口会让用户找不回来：改为最小化，保持界面与服务存活。
	runtime.WindowMinimise(a.ctx)
}

func (a *App) quit() {
	if !a.quitState.CompareAndSwap(quitStateIdle, quitStateStopping) {
		return
	}
	a.core.SetQuitting()
	go func() {
		a.cleanup()
		a.quitState.Store(quitStateReady)
		if a.ctx != nil {
			runtime.Quit(a.ctx)
		}
	}()
}

// cleanup 回收桌面壳持有的全部资源；同步执行且只执行一次。
func (a *App) cleanup() {
	a.cleanupOnce.Do(func() {
		if a.tray != nil {
			// 托盘先收起：退出过程中不再响应菜单里的启停/打开页面。
			a.tray.remove()
		}
		a.roomAudio.stop("")
		a.captureStream.stop()
		a.core.StopCrawler()
		if a.web != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = a.web.Close(ctx)
			cancel()
		}
		ctx, cancel := context.WithTimeout(context.Background(), quitTimeout)
		a.core.ShutdownManagedContext(ctx)
		cancel()
	})
}

func (a *App) showWindow() {
	if a.ctx == nil {
		return
	}
	runtime.WindowUnminimise(a.ctx)
	runtime.WindowShow(a.ctx)
	bringToFront(mainWindowHandle())
}

func (a *App) Navigate(page string) {
	if a.ctx == nil {
		return
	}
	runtime.EventsEmit(a.ctx, "navigate", page)
	if a.web != nil {
		a.web.Navigate(page)
	}
}

// ---------------------------------------------------------------- 前端绑定

// Info 返回完整快照，前端据此判断是否运行在真实宿主里（live/native）。
func (a *App) Info() (map[string]any, error) {
	out, err := a.core.Info()
	if err != nil {
		return nil, err
	}
	out["native"] = true
	out["web"] = false
	out["platform"] = "windows"
	// 背景材质：mode 是实际生效档位（Win10 上云母会降级成亚克力），supported 决定
	// 设置页里哪些选项能点。
	out["backdrop"] = describeBackdrop(a.core.Ctrl().Snapshot().Config.WindowBackdrop)
	if a.web != nil {
		// 网页端登录用 ZViewer 超级管理员账号，桌面窗口不再回显密码，
		// 只透出「数据库是否就绪」（false 时提示用 root/root 兜底）。
		out["webgui"] = a.web.Info()
	} else {
		// 网页端起不来（端口被占用之类）时也给前端一份结构一致的信息，
		// 界面据此提示「网页版 GUI 未启动」而不是显示空白卡片。
		//
		// 端口/监听地址取**当前配置**而不是 DefaultBind 子集：以前一律回落到
		// 0.0.0.0:3332，用户改了监听范围或端口后，卡片上的「监听地址」就是假的。
		cfg := a.core.Ctrl().Snapshot().Config
		port := envInt("ZVIEWER_WEB_PORT", cfg.Port)
		if port <= 0 {
			port = webgui.DefaultPort
		}
		bind := envString("ZVIEWER_WEB_BIND", cfg.BindHost)
		if strings.TrimSpace(bind) == "" {
			bind = webgui.DefaultBind
		}
		out["webgui"] = map[string]any{
			"available":     false,
			"starting":      a.webStarting.Load(),
			"bind":          net.JoinHostPort(bind, strconv.Itoa(port)),
			"port":          port,
			"urls":          []string{},
			"passwordSet":   true,
			"databaseReady": false,
			"error":         a.webErr,
		}
	}
	return out, nil
}

// Command 执行界面上的操作（与网页端 POST /api/command 等价）。
func (a *App) Command(action string, payload map[string]any) (any, error) {
	// 窗口材质是纯桌面窗口能力，不进控制台命令表：网页端没有窗口，不该能切别人
	// 的窗口材质；桌面端在前端也只经由这一条入口调用。
	if action == "window-backdrop" {
		mode, _ := payload["mode"].(string)
		return a.SetWindowBackdrop(mode)
	}
	return a.core.Command(action, payload)
}

// Window 处理窗口栏按钮：最小化/最大化/关闭/收起到托盘/托盘菜单。
func (a *App) Window(action string) error {
	if a.ctx == nil {
		return nil
	}
	switch action {
	case "minimize":
		runtime.WindowMinimise(a.ctx)
	case "maximize":
		runtime.WindowToggleMaximise(a.ctx)
	case "close":
		a.requestClose()
	case "tray":
		runtime.WindowHide(a.ctx)
	case "tray-menu":
		if a.tray != nil {
			a.tray.requestPopup()
		}
	default:
		return errors.New("未知窗口操作")
	}
	return nil
}

// OpenDocs 用系统浏览器打开使用文档。
func (a *App) OpenDocs() error {
	if a.ctx == nil {
		return console.ErrUnsupported
	}
	runtime.BrowserOpenURL(a.ctx, "https://docx.zviewer.zero251.xyz/")
	return nil
}

// SetTheme 让 Mica 材质的深浅跟随页面主题。
func (a *App) SetTheme(dark bool) {
	a.darkTheme.Store(dark)
	setBackdropTheme(windowTitle, dark)
	// 云母的深浅由系统跟随，Windows 10 的亚克力是我们自己调 accent 着色的，
	// 换主题时必须重刷一遍，否则浅色页面会叠在灰黑亚克力上。
	if a.core != nil {
		if mode := a.core.Ctrl().Snapshot().Config.WindowBackdrop; mode != "" {
			applyBackdrop(mode, dark)
		}
	}
}

// SetWindowBackdrop 切换窗口背景材质（关闭 / 云母 / 超级云母 / 亚克力）并写回配置。
// 返回实际生效的档位与系统能力，界面对 Windows 10 的回退给出提示。
func (a *App) SetWindowBackdrop(mode string) (map[string]any, error) {
	normalized, ok := controller.NormalizeWindowBackdrop(mode)
	if !ok {
		return nil, errors.New("未知的窗口背景材质")
	}
	state := applyBackdrop(normalized, a.darkTheme.Load())
	if _, err := a.core.Ctrl().Save(map[string]any{"windowBackdrop": normalized}, nil); err != nil {
		return nil, err
	}
	return map[string]any{"backdrop": state}, nil
}

// DebugLog 是开发期诊断通道：页面把关键状态写回配置目录下的 probe.log。
func (a *App) DebugLog(message string) error {
	return a.core.DebugLog(message)
}

// ---------------------------------------------------------------- Host：桌面实现

// EmitUpdate 同时推给 Wails 页面、托盘与网页端 SSE 客户端。
func (a *App) EmitUpdate(snapshot map[string]any) {
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, "desktop-update", snapshot)
	}
	if a.tray != nil {
		a.tray.refresh()
	}
	if a.web != nil {
		a.web.EmitUpdate(snapshot)
	}
}

func (a *App) Emit(name string, payload any) {
	if a.ctx != nil {
		runtime.EventsEmit(a.ctx, name, payload)
	}
	if a.web != nil {
		a.web.Emit(name, payload)
	}
}

func (a *App) OpenURL(url string) error {
	if a.ctx == nil {
		return console.ErrUnsupported
	}
	runtime.BrowserOpenURL(a.ctx, url)
	return nil
}

func (a *App) Message(title, message string) {
	if a.ctx == nil {
		return
	}
	runtime.MessageDialog(a.ctx, runtime.MessageDialogOptions{
		Type:    runtime.InfoDialog,
		Title:   title,
		Message: message,
	})
}

func (a *App) DeliverFile(name string, data []byte) error {
	if a.ctx == nil {
		return console.ErrUnsupported
	}
	target, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:            "导出",
		DefaultFilename:  name,
		DefaultDirectory: a.DownloadsDir(),
	})
	if err != nil {
		return err
	}
	if strings.TrimSpace(target) == "" {
		return console.ErrCanceled
	}
	return os.WriteFile(target, data, 0o600)
}

func (a *App) PickFile(req console.FileRequest) (string, []byte, error) {
	if a.ctx == nil {
		return "", nil, console.ErrUnsupported
	}
	filters := make([]runtime.FileFilter, 0, len(req.Filters))
	for _, item := range req.Filters {
		filters = append(filters, runtime.FileFilter{DisplayName: item.DisplayName, Pattern: item.Pattern})
	}
	path, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title:            req.Title,
		DefaultDirectory: firstNonEmpty(req.DefaultDirectory, a.DownloadsDir()),
		Filters:          filters,
	})
	if err != nil {
		return "", nil, err
	}
	if strings.TrimSpace(path) == "" {
		return "", nil, console.ErrCanceled
	}
	if info, err := os.Stat(path); err == nil && info.Size() > maxPickedFileBytes {
		return "", nil, fmt.Errorf("文件超过 %d MB，请先在本地裁剪", maxPickedFileBytes>>20)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", nil, err
	}
	return path, data, nil
}

func (a *App) OpenDataDir(path string) error {
	cmd := exec.Command("explorer.exe", path)
	hideWindow(cmd)
	return cmd.Start()
}

func (a *App) Notify(title, message string) {
	if a.tray != nil {
		a.tray.balloon(title, message)
	}
}

func (a *App) ShowWindow() { a.showWindow() }

func (a *App) SetLoginItem(enabled bool) error { return setLoginItem(enabled) }

func (a *App) LaunchUpdate(scriptPath string) error {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
		"-WindowStyle", "Hidden", "-File", scriptPath)
	hideWindow(cmd)
	return cmd.Start()
}

func (a *App) FinishAndQuit(delayMillis int) {
	go func() {
		sleep(delayMillis)
		a.quit()
	}()
}

func (a *App) DownloadsDir() string {
	if profile := os.Getenv("USERPROFILE"); profile != "" {
		return filepath.Join(profile, "Downloads")
	}
	home, _ := os.UserHomeDir()
	if home == "" {
		return ""
	}
	return filepath.Join(home, "Downloads")
}

func (a *App) TrayAvailable() bool { return a.tray != nil }

func (a *App) InitialAdmin(admin controller.InitialAdmin) {
	if a.ctx == nil {
		return
	}
	runtime.MessageDialog(a.ctx, runtime.MessageDialogOptions{
		Type:    runtime.InfoDialog,
		Title:   "首次启动：管理员账号已创建",
		Message: fmt.Sprintf("用户名：%s\n密码：%s\n\n请登录后立即修改密码。", admin.Username, admin.Password),
	})
}

// ---------------------------------------------------------------- 辅助

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func envString(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func envInt(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed <= 0 {
		return fallback
	}
	return parsed
}

// 编译期确认：桌面壳实现了控制台需要的宿主接口。
var _ console.Host = (*App)(nil)
