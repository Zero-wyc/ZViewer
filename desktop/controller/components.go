package controller

// 可选组件：Cloudflare Tunnel 用的 cloudflared、虚拟组网用的 EasyTier，
// 以及 FRP 穿透用的 frpc。
//
// 这三个二进制都不再打进桌面运行包（GUI 本体只有几十 MB 的壳 + 后端 + 网页），
// 用户第一次用到时才下载。组件库放在独立的产物仓库 ZviewerRelease 的 components 分支
// （2026-10-30 从主仓库的 public/ 迁过去），下载地址就是 GitCode 的仓库文件直链：
//
//	https://api.gitcode.com/api/v5/repos/{owner}/{repo}/raw/{file}?ref=components
//
// 为什么是 components 分支而不是 main：main 是发版产物分支，每次正式发版都会用孤儿提交
// 整体替换（只留当前版本的安装包与 latest.json），组件放进去会被下一次发版清掉。
// 为什么不是主仓库的 public/：二进制凑在一起 84 MB，放在代码仓库里每次 clone 都要拖，
// 且与「源码」没有关系；迁到产物仓库后主仓库只剩代码。
//
// 注意：**不能**用 raw.gitcode.com/{owner}/{repo}/raw/{branch}/{file}。
// 那个地址是站点的「预览」通道，除 README/LICENSE 一类被预览过的文档外
// 一律返回 403「暂不支持预览」，exe/zip 永远下不到；api/v5 的 raw 端点
// 才是真正按字节返回（支持 Range），这里只用后者。
//
// 每个组件只钉死版本与文件名，下载后不比对摘要：组件库里的文件随时可能被换成新版本，
// 若把哈希写进代码，换一次文件就要跟着改常量、发一次版，反而更容易出现「一直校验不过」。
// 下载完整性靠大小上限、Content-Length 与安装阶段的格式检查（PE 头 / ZIP 结构）保证。
// 但 Version 不只是展示值：cloudflared 每次连接前会拿本地 --version 与它比较，低于它就重下，
// 所以替换组件库里的 cloudflared 时必须同步改 Version，否则装过旧版的用户永远不会更新。

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	// componentRepo / componentRef 指向产物仓库的组件库分支（与发布流程分开，见文件头）。
	componentRepo   = "Zero-wyc/ZviewerRelease"
	componentRef    = "components"
	componentAPIRaw = "https://api.gitcode.com/api/v5/repos/" + componentRepo + "/raw/"

	componentCloudflared = "cloudflared"
	componentMesh        = "easytier"
	componentFrp         = "frpc"

	componentMaxBytes = 200 << 20
)

type componentSpec struct {
	Name string
	// File 是组件库分支根目录下的文件名，同时也是 GitCode 直链的最后一段。
	File string
	// Target 是安装到运行包里的文件名；空表示与 File 相同。
	// cloudflared 的仓库文件叫 cloudflared-windows-amd64.exe，但桌面端统一用 cloudflared.exe。
	Target  string
	Version string
	// Size 只用于进度估算与上限保护，不作为强校验（换文件时不必同步）。
	Size int64
	// GitHub 是不依赖镜像的官方来源；镜像不可达时用它兜底。
	GitHub string
	// Files 非空表示这是压缩包，只取这几个文件（按 basename 匹配）。
	Files []string
	// NoMirror 表示组件库（GitCode components 分支）里没有该平台的包，
	// 直接走官方 GitHub 下载，避免每次都先撞一次 404 再回退。
	NoMirror bool
}

var cloudflaredSpec = componentSpec{
	Name:    componentCloudflared,
	File:    "cloudflared-windows-amd64.exe",
	Target:  "cloudflared.exe",
	Version: "2026.12.0",
	Size:    55584112,
	GitHub:  "https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-windows-amd64.exe",
}

// meshSpecForPlatform 返回指定平台的 EasyTier 组件规格。
// Windows 仍走产物仓库 components 分支（GitCode 直链）优先，其余平台走官方 GitHub：
// 组件分支只放了 Windows 包，Linux / macOS 的 zip 在官方发布页。
func meshSpecForPlatform(goos, goarch string) componentSpec {
	const version = "2.6.4"
	switch goos + "/" + goarch {
	case "linux/amd64":
		return componentSpec{
			Name:     componentMesh,
			File:     "easytier-linux-x86_64-v" + version + ".zip",
			Version:  version,
			Size:     25506523,
			GitHub:   "https://github.com/EasyTier/EasyTier/releases/download/v" + version + "/easytier-linux-x86_64-v" + version + ".zip",
			Files:    []string{"easytier-core", "easytier-cli"},
			NoMirror: true,
		}
	case "linux/arm64":
		return componentSpec{
			Name:     componentMesh,
			File:     "easytier-linux-aarch64-v" + version + ".zip",
			Version:  version,
			Size:     20487230,
			GitHub:   "https://github.com/EasyTier/EasyTier/releases/download/v" + version + "/easytier-linux-aarch64-v" + version + ".zip",
			Files:    []string{"easytier-core", "easytier-cli"},
			NoMirror: true,
		}
	case "darwin/arm64":
		return componentSpec{
			Name:     componentMesh,
			File:     "easytier-macos-aarch64-v" + version + ".zip",
			Version:  version,
			Size:     30174017,
			GitHub:   "https://github.com/EasyTier/EasyTier/releases/download/v" + version + "/easytier-macos-aarch64-v" + version + ".zip",
			Files:    []string{"easytier-core", "easytier-cli"},
			NoMirror: true,
		}
	case "darwin/amd64":
		return componentSpec{
			Name:     componentMesh,
			File:     "easytier-macos-x86_64-v" + version + ".zip",
			Version:  version,
			Size:     33733545,
			GitHub:   "https://github.com/EasyTier/EasyTier/releases/download/v" + version + "/easytier-macos-x86_64-v" + version + ".zip",
			Files:    []string{"easytier-core", "easytier-cli"},
			NoMirror: true,
		}
	default:
		// windows/amd64 及未知组合保持原来的 Windows 规格：桌面端主要面向 Windows，
		// 其它架构没有对应官方包时也不至于让组件目录出现空规格。
		return componentSpec{
			Name:    componentMesh,
			File:    "easytier-windows-x86_64-v" + version + ".zip",
			Version: version,
			Size:    32657720,
			GitHub:  "https://github.com/EasyTier/EasyTier/releases/download/v" + version + "/easytier-windows-x86_64-v" + version + ".zip",
			// 只取运行所需文件：官方包里的 easytier-web*.exe 是网页控制台，用不到。
			Files: []string{"easytier-core.exe", "easytier-cli.exe", "Packet.dll", "WinDivert64.sys", "wintun.dll"},
		}
	}
}

var meshSpec = meshSpecForPlatform(runtime.GOOS, runtime.GOARCH)

// frpcSpec 是 FRP 客户端：桌面端只做客户端，服务端 frps 由用户自己在 VPS 上跑。
// 组件库存的是官方原包（文件名与上游一致），安装时只解出 frpc.exe 到运行包根目录；
// 版本必须与 FrpVersion 一致，连接前的 --version 校验会卡住不匹配的客户端。
var frpSpec = componentSpec{
	Name:    componentFrp,
	File:    "frp_0.71.1_windows_amd64.zip",
	Version: FrpVersion,
	Size:    14152383,
	GitHub:  "https://github.com/fatedier/frp/releases/download/v" + FrpVersion + "/frp_" + FrpVersion + "_windows_amd64.zip",
	// 官方包里的 frps.exe / frpc.toml / frps.toml 一律不落地。
	Files: []string{"frpc.exe"},
}

var componentCatalog = []componentSpec{cloudflaredSpec, meshSpec, frpSpec}

func componentByName(name string) (componentSpec, bool) {
	for _, spec := range componentCatalog {
		if spec.Name == name {
			return spec, true
		}
	}
	return componentSpec{}, false
}

// ComponentStatus 是单个组件的状态，直接进 Snapshot 供界面渲染。
type ComponentStatus struct {
	Name      string `json:"name"`
	Available bool   `json:"available"`
	Version   string `json:"version"`
	// State 取 idle / downloading / installing / ready / error。
	State    string `json:"state"`
	Progress int    `json:"progress"`
	Message  string `json:"message"`
	// Mirror 是实际使用的下载地址，出错时界面能直接指给用户看。
	Mirror string `json:"mirror"`
}

// ComponentsReport 按名称分发给界面；以后加组件只需在 catalog 里补一条。
type ComponentsReport struct {
	Cloudflared ComponentStatus `json:"cloudflared"`
	Mesh        ComponentStatus `json:"easytier"`
	Frp         ComponentStatus `json:"frpc"`
}

// componentState 保存下载中的瞬时状态；磁盘上是否存在一律现算，避免状态与文件不同步。
// 下载在 goroutine 里改、快照在别的 goroutine 里读，所以这里自带锁。
type componentState struct {
	mu      sync.Mutex
	items   map[string]ComponentStatus
	running map[string]bool
}

func (s *componentState) get(name string) ComponentStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	if item, ok := s.items[name]; ok {
		return item
	}
	return ComponentStatus{Name: name, State: "idle"}
}

func (s *componentState) set(status ComponentStatus) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.items == nil {
		s.items = map[string]ComponentStatus{}
	}
	s.items[status.Name] = status
}

func (s *componentState) busy(name string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running[name]
}

func (s *componentState) setBusy(name string, value bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running == nil {
		s.running = map[string]bool{}
	}
	s.running[name] = value
}

// installName 是组件装进运行包后使用的文件名。
func (s componentSpec) installName() string {
	if s.Target != "" {
		return s.Target
	}
	return s.File
}

// componentInstalled 判断组件是否已在运行包里。
func (c *Controller) componentInstalled(spec componentSpec) bool {
	switch spec.Name {
	case componentMesh:
		return c.mesh.Available()
	case componentFrp:
		// frpc 是运行包里的常驻程序：随包带的旧位置与组件库下载的位置都算已安装。
		return fileExists(c.frpcPath())
	}
	return c.root != "" && fileExists(filepath.Join(c.root, spec.installName()))
}

// componentDir 是组件解压落盘的目录：组网组件在自己的子目录，其余直接放运行包根目录
// （壳按 runtime/<名字> 找 frpc.exe，与 cloudflared 一致）。
func (c *Controller) componentDir(spec componentSpec) string {
	if spec.Name == componentMesh {
		return c.mesh.BinDir()
	}
	return c.root
}

// componentStatus 合并磁盘事实与下载状态：文件在就一定是 available。
func (c *Controller) componentStatus(spec componentSpec) ComponentStatus {
	status := c.components.get(spec.Name)
	status.Name = spec.Name
	status.Version = spec.Version
	status.Available = c.componentInstalled(spec)
	status.Mirror = spec.mirrorURL()
	if status.Available && !c.components.busy(spec.Name) {
		status.State, status.Progress, status.Message = "ready", 100, ""
	}
	return status
}

func (c *Controller) componentReport() ComponentsReport {
	return ComponentsReport{
		Cloudflared: c.componentStatus(cloudflaredSpec),
		Mesh:        c.componentStatus(meshSpec),
		Frp:         c.componentStatus(frpSpec),
	}
}

// mirrorURL 是组件在 GitCode 上的仓库直链（按字节返回，不是预览页）。
func (s componentSpec) mirrorURL() string {
	// 组件库没有该平台的包时直接用官方 GitHub 地址，状态里也不会显示一个必然 404 的镜像。
	if s.NoMirror && s.GitHub != "" {
		return s.GitHub
	}
	return componentAPIRaw + url.PathEscape(s.File) + "?ref=" + componentRef
}

// InstallComponent 异步下载并安装可选组件；立即返回，进度通过快照推送。
func (c *Controller) InstallComponent(name string) (ComponentsReport, error) {
	spec, ok := componentByName(name)
	if !ok {
		return c.componentReport(), errors.New("未知的组件")
	}
	status := c.componentStatus(spec)
	if status.Available || c.components.busy(spec.Name) {
		return c.componentReport(), nil
	}
	if c.root == "" {
		return c.componentReport(), errors.New("无法确定运行包目录，不能保存组件")
	}
	c.components.setBusy(spec.Name, true)
	status.State, status.Progress, status.Message = "downloading", 0, "正在连接下载源…"
	c.components.set(status)
	c.log("开始下载组件："+spec.Name+" "+spec.Version, "component", "INFO")
	c.emit()
	go func() {
		defer c.components.setBusy(spec.Name, false)
		c.downloadComponent(spec)
	}()
	return c.componentReport(), nil
}

// downloadComponent 依次尝试镜像与官方来源；全部失败才把组件标成 error。
func (c *Controller) downloadComponent(spec componentSpec) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	var lastErr error
	for _, link := range componentSources(spec) {
		if ctx.Err() != nil {
			break
		}
		err := c.installComponentFrom(ctx, spec, link)
		if err == nil {
			c.components.set(ComponentStatus{Name: spec.Name, Version: spec.Version, Available: true, State: "ready", Progress: 100, Mirror: spec.mirrorURL()})
			c.log(fmt.Sprintf("组件已就绪：%s %s", spec.Name, spec.Version), "component", "INFO")
			c.emit()
			// 自动组网默认开启但没有组网组件时，启动阶段会跳过入网；组件装好后
			// 立即补跑一次自动入网，不需要用户先关掉再打开开关。
			if spec.Name == componentMesh {
				go c.AutoStartMesh()
			}
			return
		}
		if ctx.Err() != nil {
			break
		}
		lastErr = err
		c.log("组件下载失败，尝试下一个来源："+err.Error(), "component", "WARN")
	}
	status := c.componentStatus(spec)
	status.State, status.Progress = "error", 0
	if lastErr != nil {
		status.Message = lastErr.Error()
	} else {
		status.Message = "下载已取消"
	}
	c.components.set(status)
	c.log("组件下载失败："+status.Message, "component", "ERROR")
	c.emit()
}

// componentSources 返回按优先级排列的下载地址：GitCode 镜像在前，官方直连兜底。
func componentSources(spec componentSpec) []string {
	out := []string{}
	for _, link := range []string{spec.mirrorURL(), spec.GitHub} {
		if link == "" || containsString(out, link) {
			continue
		}
		out = append(out, link)
	}
	return out
}

// installComponentFrom 下载单个来源并安装；任何一步失败都返回可读原因。
func (c *Controller) installComponentFrom(ctx context.Context, spec componentSpec, link string) error {
	root := c.root
	temp, err := os.CreateTemp(root, ".component-*.download")
	if err != nil {
		return fmt.Errorf("无法创建临时文件：%w", err)
	}
	tempPath := temp.Name()
	if closeErr := temp.Close(); closeErr != nil {
		_ = os.Remove(tempPath)
		return fmt.Errorf("无法创建临时文件：%w", closeErr)
	}
	defer os.Remove(tempPath)
	progress := func(done, total int64) {
		status := c.componentStatus(spec)
		status.State = "downloading"
		if total > 0 {
			status.Progress = int(done * 100 / total)
			if status.Progress > 99 && done < total {
				status.Progress = 99
			}
		}
		c.components.set(status)
		c.emit()
	}
	if err := downloadComponentFile(ctx, link, tempPath, spec, progress); err != nil {
		return err
	}
	status := c.componentStatus(spec)
	status.State, status.Progress, status.Message = "installing", 99, "正在安装…"
	c.components.set(status)
	c.emit()
	if len(spec.Files) == 0 {
		target := filepath.Join(root, spec.installName())
		return installCloudflared(ctx, tempPath, target)
	}
	return extractComponentZip(tempPath, c.componentDir(spec), spec.Files)
}

// downloadComponentFile 逐字节写入临时文件：只校验来源、体积上限与非空，不比对摘要。
func downloadComponentFile(ctx context.Context, link, target string, spec componentSpec, onProgress func(done, total int64)) error {
	parsed, err := url.Parse(link)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || !allowedComponentHost(parsed.Hostname()) {
		return errors.New("组件下载地址不在允许的来源中")
	}
	client := &http.Client{
		Timeout: 15 * time.Minute,
		CheckRedirect: func(request *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("组件下载跳转次数过多")
			}
			if !strings.EqualFold(request.URL.Scheme, "https") {
				return errors.New("组件下载被重定向到非 HTTPS 地址")
			}
			// GitHub 会跳到对象存储，GitCode 也可能跳到自己的 CDN：只要求公网 HTTPS，
			// 内容由大小上限与安装阶段的格式检查把关，重定向本身不构成信任。
			if !publicHost(request.URL.Hostname()) {
				return fmt.Errorf("组件下载跳转到未知来源：%s", request.URL.Hostname())
			}
			return nil
		},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, link, nil)
	if err != nil {
		return err
	}
	request.Header.Set("Accept", "application/octet-stream")
	request.Header.Set("User-Agent", "ZViewerDesktop")
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("无法连接下载源：%w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("下载源返回 HTTP %d", response.StatusCode)
	}
	if response.ContentLength > componentMaxBytes {
		return errors.New("组件文件超过预期大小，已取消下载")
	}
	file, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("无法写入临时文件：%w", err)
	}
	total := response.ContentLength
	if total <= 0 {
		total = spec.Size
	}
	writer := &progressWriter{dst: file, total: total, report: onProgress}
	written, copyErr := io.Copy(writer, io.LimitReader(response.Body, componentMaxBytes+1))
	closeErr := file.Close()
	if copyErr != nil {
		return fmt.Errorf("下载组件失败：%w", copyErr)
	}
	if closeErr != nil {
		return fmt.Errorf("写入组件失败：%w", closeErr)
	}
	if written > componentMaxBytes {
		return errors.New("组件文件超过预期大小，已取消下载")
	}
	if written == 0 {
		return errors.New("下载内容为空")
	}
	return nil
}

// allowedComponentHost 只放行仓库与官方发布域。
func allowedComponentHost(host string) bool {
	switch strings.ToLower(host) {
	case "api.gitcode.com", "gitcode.com", "raw.gitcode.com",
		"github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com":
		return true
	}
	return false
}

// extractComponentZip 只解出需要的文件，按 basename 匹配（官方包里有一层目录）。
func extractComponentZip(archive, dir string, names []string) error {
	reader, err := zip.OpenReader(archive)
	if err != nil {
		return errors.New("组件包不是有效的 ZIP")
	}
	defer reader.Close()
	wanted := make(map[string]bool, len(names))
	for _, name := range names {
		wanted[strings.ToLower(name)] = true
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("无法创建组件目录：%w", err)
	}
	found := 0
	for _, entry := range reader.File {
		if entry.FileInfo().IsDir() {
			continue
		}
		base := filepath.Base(entry.Name)
		if !wanted[strings.ToLower(base)] {
			continue
		}
		if err := extractZipEntry(entry, filepath.Join(dir, base)); err != nil {
			return err
		}
		found++
	}
	if found != len(names) {
		return fmt.Errorf("组件包内容不完整（%d/%d 个文件）", found, len(names))
	}
	return nil
}

func extractZipEntry(entry *zip.File, target string) error {
	source, err := entry.Open()
	if err != nil {
		return fmt.Errorf("无法读取组件包：%w", err)
	}
	defer source.Close()
	// 先写临时文件再改名：中途失败不会留下半个 exe 让下次启动直接崩。
	temp, err := os.CreateTemp(filepath.Dir(target), ".extract-*")
	if err != nil {
		return fmt.Errorf("无法写入组件目录：%w", err)
	}
	tempPath := temp.Name()
	_, copyErr := io.Copy(temp, io.LimitReader(source, componentMaxBytes))
	closeErr := temp.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(tempPath)
		if copyErr != nil {
			return fmt.Errorf("解压组件失败：%w", copyErr)
		}
		return fmt.Errorf("写入组件失败：%w", closeErr)
	}
	if err := os.Rename(tempPath, target); err != nil {
		_ = os.Remove(tempPath)
		return fmt.Errorf("无法安装组件文件（可能仍被占用）：%w", err)
	}
	// Linux / macOS 的可执行位不会跟着内容一起写出：不补 chmod +x，
	// easytier-core / easytier-cli 会直接以 permission denied 启动失败。
	if !isWindows() {
		if err := os.Chmod(target, 0o755); err != nil {
			return fmt.Errorf("无法设置组件可执行权限：%w", err)
		}
	}
	return nil
}
