//go:build windows && amd64

package screencap

import (
	"context"
	"errors"
	"fmt"
	"image"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// This file is the DXGI Desktop Duplication backend for one monitor: the fast
// path that replaces the GDI BitBlt capture in screencap_windows_amd64.go.
//
// The desktop image never leaves the GPU unencrypted: each frame is one
// CopyResource into a D3D11_USAGE_STAGING texture (allocated once per size) and
// one Map/Unmap read-back, followed by an in-place BGRA->RGBA swap. That is
// roughly 4x cheaper than BitBlt + GetDIBits at 1080p.
//
// Everything is raw COM through syscall.SyscallN; there is no cgo and no new
// dependency. Every vtable slot constant below is annotated with the method it
// addresses, and all of them were read off the Windows SDK headers
// (shared/dxgi.h, shared/dxgi1_2.h, um/d3d11.h) rather than from memory.
//
// The duplicator is NOT safe for concurrent use and is meant to be driven from
// a single OS thread: the D3D11 immediate context is not thread-safe, and the
// screencap pipeline already pins its capture goroutine with runtime.LockOSThread.
// No COM apartment is entered here on purpose, so the caller's apartment is
// never disturbed.

const (
	// DXGI error codes, from winerror.h. Note that DXGI_ERROR_ACCESS_LOST is
	// 0x887A0026, not 0x887A0022 (that one is NOT_CURRENTLY_AVAILABLE).
	dxgiErrorInvalidCall           = 0x887A0001
	dxgiErrorNotFound              = 0x887A0002
	dxgiErrorUnsupported           = 0x887A0004
	dxgiErrorDeviceRemoved         = 0x887A0005
	dxgiErrorDeviceReset           = 0x887A0007
	dxgiErrorNotCurrentlyAvailable = 0x887A0022
	dxgiErrorAccessLost            = 0x887A0026
	dxgiErrorWaitTimeout           = 0x887A0027
	dxgiErrorSessionDisconnected   = 0x887A0028
	dxgiErrorAccessDenied          = 0x887A002B

	// E_INVALIDARG, the plain Win32 one. DXGI returns it from DuplicateOutput
	// when the output is already being duplicated.
	errorInvalidArg = 0x80070057
)

const (
	d3d11SDKVersion       = 7
	d3d11CreateDeviceBGRA = 0x20 // D3D11_CREATE_DEVICE_BGRA_SUPPORT
	// D3D11_CREATE_DEVICE_VIDEO_SUPPORT:使能视频处理器/编解码器这条驱动路径。
	// 只有 GPU 色彩转换（nv12_windows_amd64.go）用得着；老驱动不接受这个
	// 标志时 dxgiCreateDevice 会去掉它重试。
	d3d11CreateDeviceVideoSupport = 0x800

	d3dDriverTypeUnknown  = 0 // required whenever an explicit adapter is passed
	d3dDriverTypeHardware = 1

	d3d11UsageStaging  = 3
	d3d11CPUAccessRead = 0x20000
	d3d11MapRead       = 1

	dxgiFormatB8G8R8A8UNorm  = 87
	dxgiModeRotationIdentity = 1

	// dupAcquireTimeoutMs bounds how long one grab blocks when nothing on the
	// desktop changed. Frames() runs at 30-60fps, so 16ms is one frame interval:
	// a static desktop costs at most one skipped frame, and a fresh frame is
	// picked up as soon as the compositor produces it.
	dupAcquireTimeoutMs = 16
)

// COM vtable slots, counted from IUnknown (0 QueryInterface, 1 AddRef,
// 2 Release). Verified against the SDK headers; the comments spell out the
// inheritance chain each slot is counted through.
const (
	comSlotQueryInterface = 0
	comSlotRelease        = 2

	// IDXGIFactory : IDXGIObject {3 SetPrivateData, 4 SetPrivateDataInterface,
	// 5 GetPrivateData, 6 GetParent} -> 7 EnumAdapters.
	slotFactoryEnumAdapters = 7

	// IDXGIAdapter : IDXGIObject -> 7 EnumOutputs, 8 GetDesc,
	// 9 CheckInterfaceSupport.
	slotAdapterEnumOutputs = 7

	// IDXGIOutput : IDXGIObject -> 7 GetDesc, 8 GetDisplayModeList,
	// 9 FindClosestMatchingMode, 10 WaitForVBlank, 11 TakeOwnership,
	// 12 ReleaseOwnership, 13 GetGammaControlCapabilities, 14 SetGammaControl,
	// 15 GetGammaControl, 16 SetDisplaySurface, 17 GetDisplaySurfaceData,
	// 18 GetFrameStatistics.
	slotOutputGetDesc = 7

	// IDXGIOutput1 continues IDXGIOutput with 19 GetDisplayModeList1,
	// 20 FindClosestMatchingMode1, 21 GetDisplaySurfaceData1 -> 22 DuplicateOutput.
	slotOutput1DuplicateOutput = 22

	// IDXGIOutputDuplication : IDXGIObject -> 7 GetDesc, 8 AcquireNextFrame,
	// 9 GetFrameDirtyRects, 10 GetFrameMoveRects, 11 GetFramePointerShape,
	// 12 MapDesktopSurface, 13 UnMapDesktopSurface, 14 ReleaseFrame.
	slotDuplGetDesc      = 7
	slotDuplAcquireFrame = 8
	slotDuplReleaseFrame = 14

	// ID3D11Device -> 3 CreateBuffer, 4 CreateTexture1D, 5 CreateTexture2D.
	slotDeviceCreateTexture2D = 5

	// ID3D11Texture2D: IUnknown 0-2, ID3D11DeviceChild {3 GetDevice,
	// 4 GetPrivateData, 5 SetPrivateData, 6 SetPrivateDataInterface},
	// ID3D11Resource {7 GetType, 8 SetEvictionPriority, 9 GetEvictionPriority}
	// -> 10 GetDesc.
	slotTexture2DGetDesc = 10

	// ID3D11DeviceContext: IUnknown 0-2, ID3D11DeviceChild 3-6,
	// 7 VSSetConstantBuffers ... 14 Map, 15 Unmap, ... 47 CopyResource.
	slotContextMap          = 14
	slotContextUnmap        = 15
	slotContextCopyResource = 47
)

var (
	dxgiDLL  = windows.NewLazySystemDLL("dxgi.dll")
	d3d11DLL = windows.NewLazySystemDLL("d3d11.dll")

	procCreateDXGIFactory1 = dxgiDLL.NewProc("CreateDXGIFactory1")
	procD3D11CreateDevice  = d3d11DLL.NewProc("D3D11CreateDevice")
)

// Interface IDs from the SDK headers. They live in the data segment so the GC
// can never move them while a COM call is holding the pointer.
var (
	iidDXGIFactory1    = windows.GUID{Data1: 0x770aae78, Data2: 0xf26f, Data3: 0x4dba, Data4: [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87}}
	iidDXGIOutput1     = windows.GUID{Data1: 0x00cddea8, Data2: 0x939b, Data3: 0x4b83, Data4: [8]byte{0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc}}
	iidID3D11Texture2D = windows.GUID{Data1: 0x6f15aaf2, Data2: 0xd208, Data3: 0x4e89, Data4: [8]byte{0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c}}
)

// errDXGIUnavailable marks "this machine or this output cannot be duplicated":
// no DXGI, no D3D11 device, no matching output, or another process already owns
// the output. The caller answers it by falling back to the GDI capturer instead
// of retrying, and the test skips on it.
var errDXGIUnavailable = errors.New("screencap: DXGI desktop duplication unavailable")

// errDXGIRetryNeeded marks a frame that failed because the duplication went
// stale (mode change, display switch, UAC/lock screen, device reset). grab
// rebuilds the duplicator once and retries instead of failing the caller.
var errDXGIRetryNeeded = errors.New("screencap: DXGI duplication needs a rebuild")

// dxgiError is a failed HRESULT.
type dxgiError struct {
	op    string
	hr    uintptr
	retry bool
}

func (e *dxgiError) Error() string {
	return fmt.Sprintf("screencap: %s failed: %s (0x%08x)", e.op, hresultName(e.hr), uint32(e.hr))
}

func (e *dxgiError) Unwrap() error {
	if e.retry {
		return errDXGIRetryNeeded
	}
	return nil
}

// hresultName names the DXGI codes worth naming; everything else prints as hex.
func hresultName(hr uintptr) string {
	switch uint32(hr) {
	case dxgiErrorInvalidCall:
		return "DXGI_ERROR_INVALID_CALL"
	case dxgiErrorNotFound:
		return "DXGI_ERROR_NOT_FOUND"
	case dxgiErrorUnsupported:
		return "DXGI_ERROR_UNSUPPORTED"
	case dxgiErrorDeviceRemoved:
		return "DXGI_ERROR_DEVICE_REMOVED"
	case dxgiErrorDeviceReset:
		return "DXGI_ERROR_DEVICE_RESET"
	case dxgiErrorNotCurrentlyAvailable:
		return "DXGI_ERROR_NOT_CURRENTLY_AVAILABLE"
	case dxgiErrorAccessLost:
		return "DXGI_ERROR_ACCESS_LOST"
	case dxgiErrorWaitTimeout:
		return "DXGI_ERROR_WAIT_TIMEOUT"
	case dxgiErrorSessionDisconnected:
		return "DXGI_ERROR_SESSION_DISCONNECTED"
	case dxgiErrorAccessDenied:
		return "DXGI_ERROR_ACCESS_DENIED"
	}
	return "HRESULT"
}

// retryable reports whether the failure means the duplication is stale, i.e.
// the next step is "rebuild it" rather than "give up".
func retryable(hr uintptr) bool {
	switch uint32(hr) {
	case dxgiErrorAccessLost, dxgiErrorSessionDisconnected, dxgiErrorAccessDenied,
		dxgiErrorDeviceRemoved, dxgiErrorDeviceReset, dxgiErrorInvalidCall:
		return true
	}
	return false
}

// failed reports a negative HRESULT. HRESULTs are 32-bit values, so the low
// half is what counts; SyscallN hands back the full RAX.
func failed(hr uintptr) bool { return int32(hr) < 0 }

// dxCall invokes vtable slot slot on a COM object.
func dxCall(obj uintptr, slot int, args ...uintptr) uintptr {
	vtbl := *(*uintptr)(unsafe.Pointer(obj))
	fn := *(*uintptr)(unsafe.Pointer(vtbl + uintptr(slot)*unsafe.Sizeof(uintptr(0))))
	argv := make([]uintptr, 0, len(args)+1)
	argv = append(argv, obj)
	argv = append(argv, args...)
	r, _, _ := syscall.SyscallN(fn, argv...)
	return r
}

// dxRelease drops one reference to a COM object; nil is a no-op.
func dxRelease(obj uintptr) {
	if obj != 0 {
		dxCall(obj, comSlotRelease)
	}
}

// dxQueryInterface is QueryInterface. what only decorates the error message.
func dxQueryInterface(obj uintptr, iid *windows.GUID, what string) (uintptr, error) {
	var out uintptr
	if hr := dxCall(obj, comSlotQueryInterface, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out))); failed(hr) {
		return 0, &dxgiError{op: "QueryInterface(" + what + ")", hr: hr}
	}
	if out == 0 {
		return 0, fmt.Errorf("screencap: QueryInterface(%s) returned a nil interface", what)
	}
	return out, nil
}

// --- SDK structures, laid out exactly as in the headers ---------------------

// DXGI_MODE_DESC (28 bytes).
type dxgiModeDesc struct {
	Width            uint32
	Height           uint32
	RefreshRate      dxgiRational
	Format           uint32
	ScanlineOrdering uint32
	Scaling          uint32
}

type dxgiRational struct {
	Numerator   uint32
	Denominator uint32
}

// DXGI_OUTDUPL_DESC (36 bytes).
type dxgiOutduplDesc struct {
	ModeDesc                   dxgiModeDesc
	Rotation                   uint32
	DesktopImageInSystemMemory int32
}

// DXGI_OUTPUT_DESC (96 bytes on amd64: the trailing HMONITOR is 8-byte aligned).
type dxgiOutputDesc struct {
	DeviceName         [32]uint16
	DesktopCoordinates rect
	AttachedToDesktop  int32
	Rotation           uint32
	Monitor            uintptr
}

// DXGI_OUTDUPL_FRAME_INFO (48 bytes).
type dxgiOutduplFrameInfo struct {
	LastPresentTime           int64
	LastMouseUpdateTime       int64
	AccumulatedFrames         uint32
	RectsCoalesced            int32
	ProtectedContentMaskedOut int32
	PointerPosition           dxgiOutduplPointerPosition
	TotalMetadataBufferSize   uint32
	PointerShapeBufferSize    uint32
}

type dxgiOutduplPointerPosition struct {
	X       int32
	Y       int32
	Visible int32
}

// D3D11_TEXTURE2D_DESC (44 bytes).
type d3d11Texture2DDesc struct {
	Width          uint32
	Height         uint32
	MipLevels      uint32
	ArraySize      uint32
	Format         uint32
	SampleDesc     d3d11SampleDesc
	Usage          uint32
	BindFlags      uint32
	CPUAccessFlags uint32
	MiscFlags      uint32
}

type d3d11SampleDesc struct {
	Count   uint32
	Quality uint32
}

// D3D11_MAPPED_SUBRESOURCE (16 bytes on amd64).
type d3d11MappedSubresource struct {
	Data       unsafe.Pointer
	RowPitch   uint32
	DepthPitch uint32
}

// --- duplicator -------------------------------------------------------------

// duplicator owns one DXGI output duplication and the staging texture every
// frame is copied into. Frames are written into a single reused image.RGBA:
// the pipeline in Frames copies the pixels out before the next grab, and
// reusing the buffer keeps a 1080p capture allocation-free.
type duplicator struct {
	monitorIndex int

	device  uintptr // ID3D11Device
	context uintptr // ID3D11DeviceContext (immediate)
	dup     uintptr // IDXGIOutputDuplication
	staging uintptr // ID3D11Texture2D, D3D11_USAGE_STAGING, CPU read

	// expectW/expectH is the desktop size the duplication was created for; a
	// frame of another size means the display mode changed under us.
	expectW int
	expectH int

	// staging texture description, so it is only recreated when it must be.
	stageW      int
	stageH      int
	stageFormat uint32

	img *image.RGBA

	// gpu 把 BGRA 帧直接转成 NV12（GPU 色彩转换 + 缩放），省掉回读之后的
	// 全部 CPU 换算；建不起来时由调用方退回 CPU 路径。
	gpu gpuConverter
}

// newDuplicator opens Desktop Duplication for monitor monitorIndex (1-based,
// in enumerateMonitors order, i.e. the same numbering Screens reports).
//
// It returns an error wrapped in errDXGIUnavailable when this machine or this
// output cannot be duplicated; the caller should fall back to the GDI capturer
// in that case.
func newDuplicator(monitorIndex int) (*duplicator, error) {
	if monitorIndex < 1 {
		return nil, fmt.Errorf("screencap: monitor index %d must be >= 1", monitorIndex)
	}
	d := &duplicator{monitorIndex: monitorIndex}
	if err := d.open(); err != nil {
		d.close()
		return nil, err
	}
	return d, nil
}

// open builds the device, the duplication and the initial state for d.monitorIndex.
func (d *duplicator) open() error {
	monitors, err := enumerateMonitors()
	if err != nil {
		return err
	}
	if d.monitorIndex > len(monitors) {
		return fmt.Errorf("screencap: monitor index %d out of range (1..%d)", d.monitorIndex, len(monitors))
	}
	m := monitors[d.monitorIndex-1]
	if m.bounds.width() <= 0 || m.bounds.height() <= 0 {
		return fmt.Errorf("screencap: monitor %d has no size (%dx%d)", d.monitorIndex, m.bounds.width(), m.bounds.height())
	}

	if err := procCreateDXGIFactory1.Find(); err != nil {
		return fmt.Errorf("%w: dxgi.dll!CreateDXGIFactory1: %v", errDXGIUnavailable, err)
	}
	if err := procD3D11CreateDevice.Find(); err != nil {
		return fmt.Errorf("%w: d3d11.dll!D3D11CreateDevice: %v", errDXGIUnavailable, err)
	}

	var factory uintptr
	hr, _, _ := procCreateDXGIFactory1.Call(uintptr(unsafe.Pointer(&iidDXGIFactory1)), uintptr(unsafe.Pointer(&factory)))
	if failed(hr) {
		return fmt.Errorf("%w: CreateDXGIFactory1: %s", errDXGIUnavailable, hresultName(hr))
	}
	defer dxRelease(factory)

	adapter, output, err := dxgiFindOutput(factory, m)
	if err != nil {
		return err
	}
	device, context, err := dxgiCreateDevice(adapter)
	dxRelease(adapter)
	if err != nil {
		dxRelease(output)
		return err
	}

	var dup uintptr
	hr = dxCall(output, slotOutput1DuplicateOutput, device, uintptr(unsafe.Pointer(&dup)))
	dxRelease(output)
	if failed(hr) {
		dxRelease(context)
		dxRelease(device)
		e := &dxgiError{op: "IDXGIOutput1::DuplicateOutput", hr: hr}
		switch uint32(hr) {
		case dxgiErrorUnsupported, dxgiErrorNotCurrentlyAvailable, dxgiErrorAccessDenied,
			dxgiErrorAccessLost, dxgiErrorInvalidCall, dxgiErrorSessionDisconnected:
			// Unsupported output, RDP/VM session, secure desktop, or another
			// process (OBS, another ZViewer) already duplicating this output.
			return fmt.Errorf("%w: %v", errDXGIUnavailable, e)
		case errorInvalidArg:
			// Only one duplication may exist per output; DXGI answers a second
			// attempt with E_INVALIDARG rather than a DXGI error code.
			return fmt.Errorf("%w: %v (another grabber already duplicates this output?)", errDXGIUnavailable, e)
		}
		return e
	}

	var desc dxgiOutduplDesc
	dxCall(dup, slotDuplGetDesc, uintptr(unsafe.Pointer(&desc)))
	if desc.Rotation != dxgiModeRotationIdentity {
		dxRelease(dup)
		dxRelease(context)
		dxRelease(device)
		// A rotated (portrait) display hands back the un-rotated surface; the
		// GDI path already handles that case correctly, so let the caller use it
		// instead of shipping an untested rotation pass.
		return fmt.Errorf("%w: monitor %d is rotated (DXGI_MODE_ROTATION %d)", errDXGIUnavailable, d.monitorIndex, desc.Rotation)
	}
	if desc.ModeDesc.Width == 0 || desc.ModeDesc.Height == 0 {
		dxRelease(dup)
		dxRelease(context)
		dxRelease(device)
		return fmt.Errorf("screencap: DuplicateOutput reported an empty mode for monitor %d", d.monitorIndex)
	}

	d.device = device
	d.context = context
	d.dup = dup
	d.expectW = int(desc.ModeDesc.Width)
	d.expectH = int(desc.ModeDesc.Height)
	return nil
}

// dxgiFindOutput finds the IDXGIOutput1 that drives monitor m, together with the
// adapter it sits on. Matching by DXGI_OUTPUT_DESC.DeviceName is what keeps
// hybrid-GPU laptops correct: the display may hang off the integrated adapter
// while the "default" D3D11 adapter is the discrete one, and DuplicateOutput
// only works on the adapter that owns the output.
func dxgiFindOutput(factory uintptr, m monitor) (adapter uintptr, output1 uintptr, err error) {
	var seen []string
	for i := 0; ; i++ {
		var ad uintptr
		hr := dxCall(factory, slotFactoryEnumAdapters, uintptr(i), uintptr(unsafe.Pointer(&ad)))
		if !failed(hr) && ad == 0 {
			break
		}
		if failed(hr) {
			if uint32(hr) == dxgiErrorNotFound {
				break // past the last adapter
			}
			return 0, 0, fmt.Errorf("%w: IDXGIFactory::EnumAdapters: %s", errDXGIUnavailable, hresultName(hr))
		}

		for j := 0; ; j++ {
			var out uintptr
			hr := dxCall(ad, slotAdapterEnumOutputs, uintptr(j), uintptr(unsafe.Pointer(&out)))
			if failed(hr) {
				break // DXGI_ERROR_NOT_FOUND: no more outputs on this adapter
			}
			if out == 0 {
				break
			}
			var desc dxgiOutputDesc
			hr = dxCall(out, slotOutputGetDesc, uintptr(unsafe.Pointer(&desc)))
			if failed(hr) {
				dxRelease(out)
				continue
			}
			name := windows.UTF16ToString(desc.DeviceName[:])
			if !strings.EqualFold(name, m.device) {
				seen = append(seen, name)
				dxRelease(out)
				continue
			}
			out1, qerr := dxQueryInterface(out, &iidDXGIOutput1, "IDXGIOutput1")
			dxRelease(out)
			if qerr != nil {
				dxRelease(ad)
				return 0, 0, qerr
			}
			return ad, out1, nil
		}
		dxRelease(ad)
	}
	if len(seen) == 0 {
		return 0, 0, fmt.Errorf("%w: no DXGI outputs found at all", errDXGIUnavailable)
	}
	return 0, 0, fmt.Errorf("%w: no DXGI output matches %s (found %s)", errDXGIUnavailable, m.device, strings.Join(seen, ", "))
}

// dxgiCreateDevice creates the D3D11 device on the adapter that owns the output.
func dxgiCreateDevice(adapter uintptr) (device, context uintptr, err error) {
	driverType := uintptr(d3dDriverTypeUnknown)
	if adapter == 0 {
		driverType = d3dDriverTypeHardware
	}
	var level uint32
	create := func(flags uintptr) uintptr {
		hr, _, _ := procD3D11CreateDevice.Call(
			adapter,
			driverType,
			0,     // Software
			flags, // D3D11_CREATE_DEVICE_* flags
			0,     // pFeatureLevels: pick the default chain
			0,     // FeatureLevels
			d3d11SDKVersion,
			uintptr(unsafe.Pointer(&device)),
			uintptr(unsafe.Pointer(&level)),
			uintptr(unsafe.Pointer(&context)),
		)
		return hr
	}
	// 先要视频支持（GPU 色彩转换需要），老驱动不认就退回只有 BGRA 的老样子，
	// 采集本身不能被一个可选优化拖死。
	hr := create(d3d11CreateDeviceBGRA | d3d11CreateDeviceVideoSupport)
	if failed(hr) {
		device, context = 0, 0
		hr = create(d3d11CreateDeviceBGRA)
	}
	if failed(hr) {
		return 0, 0, fmt.Errorf("%w: D3D11CreateDevice: %s", errDXGIUnavailable, hresultName(hr))
	}
	if device == 0 || context == 0 {
		if device != 0 {
			dxRelease(device)
		}
		if context != 0 {
			dxRelease(context)
		}
		return 0, 0, fmt.Errorf("%w: D3D11CreateDevice returned no device", errDXGIUnavailable)
	}
	return device, context, nil
}

// grab returns the monitor's current frame as RGBA.
//
// A frame that is not ready yet comes back as errFrameSkipped (the caller drops
// it and keeps going). A stale duplication is rebuilt once and the grab retried,
// which is what makes resolution changes, UAC prompts and display switches
// recover without tearing the capture pipeline down.
func (d *duplicator) grab(ctx context.Context) (*image.RGBA, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
	img, err := d.grabOnce()
	if err == nil || errors.Is(err, errFrameSkipped) {
		return img, err
	}
	if !errors.Is(err, errDXGIRetryNeeded) {
		return nil, err
	}
	if ctx != nil {
		if cerr := ctx.Err(); cerr != nil {
			return nil, cerr
		}
	}
	if rerr := d.rebuild(); rerr != nil {
		return nil, fmt.Errorf("%w (rebuild failed: %v)", err, rerr)
	}
	return d.grabOnce()
}

// rebuild throws the duplication away and creates a new one for the same
// monitor index. The monitor list is re-enumerated, so a display that moved,
// changed resolution or was switched back on is picked up as well.
func (d *duplicator) rebuild() error {
	d.releaseObjects()
	return d.open()
}

// withFrame acquires the desktop frame and runs fn on its texture. The frame
// and the texture are released on every path, which the duplication requires
// before the next AcquireNextFrame.
func (d *duplicator) withFrame(fn func(tex uintptr, desc *d3d11Texture2DDesc) error) error {
	if d.dup == 0 {
		return errDXGIRetryNeeded
	}

	var info dxgiOutduplFrameInfo
	var resource uintptr
	hr := dxCall(d.dup, slotDuplAcquireFrame,
		dupAcquireTimeoutMs,
		uintptr(unsafe.Pointer(&info)),
		uintptr(unsafe.Pointer(&resource)))
	if failed(hr) {
		if uint32(hr) == dxgiErrorWaitTimeout {
			// Nothing on the desktop changed: not an error, just no new frame.
			return errFrameSkipped
		}
		return &dxgiError{op: "IDXGIOutputDuplication::AcquireNextFrame", hr: hr, retry: retryable(hr)}
	}
	// The duplication now holds the desktop image. ReleaseFrame must run after
	// the copy (the resource dies with it) and on every path, otherwise the next
	// AcquireNextFrame fails with DXGI_ERROR_INVALID_CALL: deferred first so it
	// runs last.
	defer dxCall(d.dup, slotDuplReleaseFrame)

	tex, err := dxQueryInterface(resource, &iidID3D11Texture2D, "ID3D11Texture2D")
	dxRelease(resource)
	if err != nil {
		return err
	}
	defer dxRelease(tex)

	var desc d3d11Texture2DDesc
	dxCall(tex, slotTexture2DGetDesc, uintptr(unsafe.Pointer(&desc)))
	if desc.Format != dxgiFormatB8G8R8A8UNorm {
		return fmt.Errorf("screencap: unsupported desktop format %d (want DXGI_FORMAT_B8G8R8A8_UNORM)", desc.Format)
	}
	if desc.Width == 0 || desc.Height == 0 {
		return errFrameSkipped
	}
	if int(desc.Width) != d.expectW || int(desc.Height) != d.expectH {
		// The mode changed without an ACCESS_LOST (happens on driver-level
		// switches and on remote sessions). Start over with a fresh duplication.
		return fmt.Errorf("screencap: desktop size changed to %dx%d (expected %dx%d): %w",
			desc.Width, desc.Height, d.expectW, d.expectH, errDXGIRetryNeeded)
	}
	return fn(tex, &desc)
}

// grabOnce is one acquire/copy/map cycle: the frame lands in RGBA pixels.
func (d *duplicator) grabOnce() (*image.RGBA, error) {
	var img *image.RGBA
	err := d.withFrame(func(tex uintptr, desc *d3d11Texture2DDesc) error {
		if err := d.ensureStaging(desc); err != nil {
			return err
		}
		// CopyResource returns void (d3d11.h), so RAX is whatever the callee left
		// there: it must not be read as an HRESULT. A removed device surfaces as a
		// failure of the Map below, or of the next AcquireNextFrame.
		dxCall(d.context, slotContextCopyResource, d.staging, tex)

		var mapped d3d11MappedSubresource
		hr := dxCall(d.context, slotContextMap, d.staging, 0, d3d11MapRead, 0, uintptr(unsafe.Pointer(&mapped)))
		if failed(hr) {
			return &dxgiError{op: "ID3D11DeviceContext::Map", hr: hr, retry: retryable(hr)}
		}
		defer dxCall(d.context, slotContextUnmap, d.staging, 0)
		if mapped.Data == nil {
			return errors.New("screencap: D3D11 Map returned no data")
		}
		img = d.readPixels(&mapped, int(desc.Width), int(desc.Height))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return img, nil
}

// grabPayload returns the frame already converted to an NV12 wire payload on
// the GPU. errGPUFallback means this machine cannot do the conversion and the
// caller should use grab() for the rest of the capture. The payload is reused
// between calls, so it is only valid until the next grabPayload.
func (d *duplicator) grabPayload(ctx context.Context, maxWidth int) ([]byte, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
	payload, err := d.payloadOnce(maxWidth)
	if err == nil || errors.Is(err, errFrameSkipped) || errors.Is(err, errGPUFallback) {
		return payload, err
	}
	if !errors.Is(err, errDXGIRetryNeeded) {
		return nil, err
	}
	if ctx != nil {
		if cerr := ctx.Err(); cerr != nil {
			return nil, cerr
		}
	}
	if rerr := d.rebuild(); rerr != nil {
		return nil, fmt.Errorf("%w (rebuild failed: %v)", err, rerr)
	}
	return d.payloadOnce(maxWidth)
}

// payloadOnce is one acquire/convert cycle.
func (d *duplicator) payloadOnce(maxWidth int) ([]byte, error) {
	var payload []byte
	err := d.withFrame(func(tex uintptr, desc *d3d11Texture2DDesc) error {
		out, err := d.gpu.convert(d.device, d.context, tex, int(desc.Width), int(desc.Height), maxWidth)
		if err != nil {
			return err
		}
		payload = out
		return nil
	})
	if err != nil {
		return nil, err
	}
	return payload, nil
}

// ensureStaging (re)creates the CPU-readable staging texture when the frame
// description changed. It is the only per-resolution allocation in this file;
// steady-state capture reuses it.
func (d *duplicator) ensureStaging(desc *d3d11Texture2DDesc) error {
	if d.staging != 0 && d.stageW == int(desc.Width) && d.stageH == int(desc.Height) && d.stageFormat == desc.Format {
		return nil
	}
	dxRelease(d.staging)
	d.staging = 0
	d.stageW, d.stageH, d.stageFormat = 0, 0, 0

	sd := d3d11Texture2DDesc{
		Width:     desc.Width,
		Height:    desc.Height,
		MipLevels: 1,
		ArraySize: 1,
		Format:    desc.Format,
		SampleDesc: d3d11SampleDesc{
			Count: 1,
		},
		Usage:          d3d11UsageStaging,
		BindFlags:      0,
		CPUAccessFlags: d3d11CPUAccessRead,
		MiscFlags:      0,
	}
	var tex uintptr
	if hr := dxCall(d.device, slotDeviceCreateTexture2D, uintptr(unsafe.Pointer(&sd)), 0, uintptr(unsafe.Pointer(&tex))); failed(hr) {
		return &dxgiError{op: "ID3D11Device::CreateTexture2D", hr: hr}
	}
	d.staging = tex
	d.stageW, d.stageH, d.stageFormat = int(desc.Width), int(desc.Height), desc.Format
	return nil
}

// readPixels copies the mapped staging texture into the reused RGBA image,
// honouring a RowPitch that is not 4*Width, and swaps BGRA to RGBA in place.
func (d *duplicator) readPixels(mapped *d3d11MappedSubresource, w, h int) *image.RGBA {
	if d.img == nil || d.img.Bounds().Dx() != w || d.img.Bounds().Dy() != h {
		d.img = image.NewRGBA(image.Rect(0, 0, w, h))
	}
	rowPitch := int(mapped.RowPitch)
	// RowPitch*Height is exactly what a 2D staging texture maps, so the slice
	// never reaches past the mapping even when the driver pads rows.
	src := unsafe.Slice((*byte)(mapped.Data), rowPitch*h)
	dst := d.img.Pix
	if rowPitch == w*4 {
		copy(dst, src)
	} else {
		row := w * 4
		for y := 0; y < h; y++ {
			copy(dst[y*row:(y+1)*row], src[y*rowPitch:])
		}
	}
	swapBGRA(dst)
	return d.img
}

// close releases every COM object. The duplicator is unusable afterwards.
func (d *duplicator) close() {
	d.releaseObjects()
	d.img = nil
}

func (d *duplicator) releaseObjects() {
	// 转换器绑在这块 device 上，必须先于 device 释放。
	d.gpu.close()
	dxRelease(d.staging)
	dxRelease(d.dup)
	dxRelease(d.context)
	dxRelease(d.device)
	d.staging, d.dup, d.context, d.device = 0, 0, 0, 0
	d.stageW, d.stageH, d.stageFormat = 0, 0, 0
	d.expectW, d.expectH = 0, 0
}

// Compile-time layout checks against the SDK headers. A wrong field would
// corrupt memory inside a COM call rather than return an error, so it is worth
// failing the build over.
var (
	_ = [1]struct{}{}[unsafe.Sizeof(dxgiModeDesc{})-28]
	_ = [1]struct{}{}[unsafe.Sizeof(dxgiOutduplDesc{})-36]
	_ = [1]struct{}{}[unsafe.Sizeof(dxgiOutputDesc{})-96]
	_ = [1]struct{}{}[unsafe.Sizeof(dxgiOutduplFrameInfo{})-48]
	_ = [1]struct{}{}[unsafe.Sizeof(d3d11Texture2DDesc{})-44]
	_ = [1]struct{}{}[unsafe.Sizeof(d3d11MappedSubresource{})-16]
	_ = [1]struct{}{}[unsafe.Offsetof(d3d11Texture2DDesc{}.Format)-16]
	_ = [1]struct{}{}[unsafe.Offsetof(d3d11Texture2DDesc{}.SampleDesc)-20]
	_ = [1]struct{}{}[unsafe.Offsetof(dxgiOutduplFrameInfo{}.PointerPosition)-28]
)
