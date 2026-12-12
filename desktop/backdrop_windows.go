package main

// 窗口背景材质：云母 / 超级云母（Mica Alt）/ 亚克力 / 关闭。
//
// 两条系统路径：
//   - Windows 11 22H2（build ≥ 22621）起有 DWMWA_SYSTEMBACKDROP_TYPE，
//     DWM 直接画云母（2）、亚克力（3）、超级云母（4，设置里叫「Tabbed 背景」）；
//   - Windows 10 1803（build ≥ 17134）起可以用 SetWindowCompositionAttribute 的
//     ACCENT_ENABLE_ACRYLICBLURBEHIND 手工做亚克力。云母是 Win11 独有材质，在
//     Win10 上回退成亚克力并如实告知界面；更老的系统只能关掉透明。
//
// 材质由 DWM 画在窗口背后，页面透出多少由 CSS 的 html.mica 决定：两者必须同时
// 切换，否则会出现「开着云母但页面不透明」或者「关了材质页面还透背景」。

import (
	"unsafe"

	"golang.org/x/sys/windows"

	"zviewer/desktop/controller"
)

const (
	buildBackdropTypes = 22621 // Windows 11 22H2：DWM 系统背景类型
	buildAcrylicAccent = 17134 // Windows 10 1803：SetWindowCompositionAttribute 亚克力

	dwmwaSystemBackdropType = 38
	backdropNone            = 1
	backdropMica            = 2
	backdropAcrylic         = 3
	backdropTabbed          = 4 // Mica Alt / 超级云母

	wcaAccentPolicy         = 19
	accentDisabled          = 0
	accentEnableAcrylicBlur = 4 // ACCENT_ENABLE_ACRYLICBLURBEHIND
	accentFlagAcrylicTint   = 0x2
)

// accentPolicy 对应 ACCENT_POLICY（4 个 DWORD，16 字节）。
type accentPolicy struct {
	State     uint32
	Flags     uint32
	Gradient  uint32
	Animation uint32
}

// windowCompositionAttribData 对应 WINDOWCOMPOSITIONATTRIBDATA。
type windowCompositionAttribData struct {
	Attrib uint32
	Data   unsafe.Pointer
	Size   uintptr
}

// osVersionInfo 对应 RtlGetVersion 的 OSVERSIONINFOW。
type osVersionInfo struct {
	Size       uint32
	Major      uint32
	Minor      uint32
	Build      uint32
	PlatformID uint32
	CSDVersion [128]uint16
}

var (
	backdropUser32                    = windows.NewLazySystemDLL("user32.dll")
	procSetWindowCompositionAttribute = backdropUser32.NewProc("SetWindowCompositionAttribute")
	backdropNtdll                     = windows.NewLazySystemDLL("ntdll.dll")
	procRtlGetVersion                 = backdropNtdll.NewProc("RtlGetVersion")
)

// windowsBuildNumber 取自 RtlGetVersion：GetVersionEx 在 Win8.1+ 会被应用兼容性
// 清单改写成 6.2，只有 RtlGetVersion 拿到真实 build。
func windowsBuildNumber() uint32 {
	var info osVersionInfo
	info.Size = uint32(unsafe.Sizeof(info))
	if status, _, _ := procRtlGetVersion.Call(uintptr(unsafe.Pointer(&info))); status != 0 {
		return 0
	}
	return info.Build
}

// backdropState 是给界面看的材质结果：实际生效的档位、系统支持哪些、为什么回退。
type backdropState struct {
	Requested string   `json:"requested"`
	Mode      string   `json:"mode"`
	Supported []string `json:"supported"`
	OS        string   `json:"os"` // win11 / win10 / legacy
	Build     uint32   `json:"build"`
	Note      string   `json:"note"`
}

// describeBackdrop 只算不应用：设置页打开时也要知道哪些选项能点。
func describeBackdrop(requested string) backdropState {
	build := windowsBuildNumber()
	state := backdropState{
		Requested: requested,
		Mode:      controller.WindowBackdropOff,
		Build:     build,
	}
	switch {
	case build >= buildBackdropTypes:
		state.OS = "win11"
		state.Supported = []string{
			controller.WindowBackdropOff,
			controller.WindowBackdropMica,
			controller.WindowBackdropMicaAlt,
			controller.WindowBackdropAcrylic,
		}
	case build >= buildAcrylicAccent:
		state.OS = "win10"
		state.Supported = []string{controller.WindowBackdropOff, controller.WindowBackdropAcrylic}
	default:
		state.OS = "legacy"
		state.Supported = []string{controller.WindowBackdropOff}
		state.Note = "系统版本过低：背景材质需要 Windows 10 1803 及以上"
	}

	switch state.OS {
	case "legacy":
		state.Mode = controller.WindowBackdropOff
	case "win10":
		// Win10 没有云母：退回亚克力，视觉上仍是一层模糊，只是不是系统材质。
		if requested == controller.WindowBackdropMica || requested == controller.WindowBackdropMicaAlt {
			state.Mode = controller.WindowBackdropAcrylic
			state.Note = "Windows 10 没有云母材质，已回退为亚克力"
		} else {
			state.Mode = requested
		}
	default:
		state.Mode = requested
	}
	return state
}

// applyBackdrop 把材质应用到主窗口，返回实际生效的档位。
// dark 只影响 Win10 亚克力的着色（云母由系统跟随主题）。
func applyBackdrop(requested string, dark bool) backdropState {
	state := describeBackdrop(requested)
	hwnd := mainWindowHandle()
	if hwnd == 0 {
		return state
	}
	switch state.OS {
	case "win11":
		value := int32(backdropNone)
		switch state.Mode {
		case controller.WindowBackdropMica:
			value = backdropMica
		case controller.WindowBackdropMicaAlt:
			value = backdropTabbed
		case controller.WindowBackdropAcrylic:
			value = backdropAcrylic
		}
		procDwmSetAttribute.Call(hwnd, uintptr(dwmwaSystemBackdropType),
			uintptr(unsafe.Pointer(&value)), unsafe.Sizeof(value))
	case "win10":
		applyAccentBackdrop(hwnd, state.Mode, dark)
	}
	return state
}

// applyAccentBackdrop 是 Win10 的亚克力路径；关闭时显式写 ACCENT_DISABLED，
// 否则窗口会保留上一次的模糊（注册表或旧配置留下的）。
func applyAccentBackdrop(hwnd uintptr, mode string, dark bool) {
	policy := accentPolicy{State: accentDisabled}
	if mode == controller.WindowBackdropAcrylic {
		policy.State = accentEnableAcrylicBlur
		policy.Flags = accentFlagAcrylicTint
		// GradientColor 是 ABGR，alpha 决定「奶白/灰黑」的浓度。太浓会盖掉桌面
		// 壁纸，太淡又看不清前景文字，0xB4（约 70%）是 Win10 亚克力的常见取值。
		if dark {
			policy.Gradient = 0xB4000000
		} else {
			policy.Gradient = 0xB4FFFFFF
		}
	}
	data := windowCompositionAttribData{
		Attrib: wcaAccentPolicy,
		Data:   unsafe.Pointer(&policy),
		Size:   unsafe.Sizeof(policy),
	}
	procSetWindowCompositionAttribute.Call(hwnd, uintptr(unsafe.Pointer(&data)))
}
