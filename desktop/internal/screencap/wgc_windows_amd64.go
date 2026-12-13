//go:build windows && amd64

package screencap

// Windows.Graphics.Capture (WGC) backend for window targets.
//
// The GDI path in screencap_windows_amd64.go (PrintWindow with
// PW_RENDERFULLCONTENT, then BitBlt of the window DC) cannot see
// DirectComposition content: Chrome, Electron apps and 网易云音乐 hand back a
// perfectly black bitmap for both attempts, because their pixels only exist in
// the compositor. WGC asks the compositor for the window's surface instead, so
// the frames carry the real pixels.
//
// The chain is:
//
//	RoGetActivationFactory("Windows.Graphics.Capture.GraphicsCaptureItem")
//	  -> IGraphicsCaptureItemInterop::CreateForWindow
//	D3D11CreateDevice(BGRA) -> IDXGIDevice
//	  -> CreateDirect3D11DeviceFromDXGIDevice (the IDirect3DDevice the pool wants)
//	IDirect3D11CaptureFramePoolStatics2::CreateFreeThreaded
//	IDirect3D11CaptureFramePool::CreateCaptureSession + StartCapture
//
// and then per frame:
//
//	IDirect3D11CaptureFrame::get_Surface -> IDirect3DDxgiInterfaceAccess
//	  -> ID3D11Texture2D -> CopyResource into a STAGING texture -> Map/Unmap
//
// so the GPU->CPU read-back, the BGRA->RGBA swap and the scale/JPEG pipeline are
// the exact same ones the DXGI desktop duplicator already uses.
//
// Everything is raw COM/WinRT through syscall.SyscallN: no cgo, no new module
// dependency. Every IID and every vtable slot below was read off the installed
// Windows SDK (winrt/windows.graphics.capture.idl,
// um/Windows.Graphics.Capture.Interop.h,
// um/Windows.Graphics.DirectX.Direct3D11.Interop.h and the winrt/ ABI headers),
// not from memory: a wrong slot corrupts memory instead of returning an error,
// so each constant names the interface it belongs to and the methods it is
// counted past.
//
// Like the DXGI duplicator this type is bound to one OS thread and is not safe
// for concurrent use: Frames pins its capture goroutine with
// runtime.LockOSThread, and that is also where the WinRT apartment is entered
// and left. The pool is created free-threaded and every object used here is
// agile, so no message pump and no UI thread are needed.

import (
	"errors"
	"fmt"
	"image"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	// RO_INIT_TYPE (roapi.h). A free-threaded pool plus agile objects means the
	// apartment type does not matter much, but MTA never blocks on a message
	// pump, which the capture goroutine does not have.
	roInitMultithreaded = 1

	// S_FALSE from RoInitialize: COM was already initialised on this thread, so
	// there is nothing to uninitialise.
	roSFalse = 1

	// RPC_E_CHANGED_MODE: the thread already lives in another apartment, so
	// RoInitialize cannot switch it. Agile WinRT objects still work, and nothing
	// here needs a specific apartment, so this is not fatal.
	rpcChangedMode = 0x80010106

	// errorAccessDenied is E_ACCESSDENIED (winerror.h), the plain Win32 one.
	errorAccessDenied = 0x80070005

	// wgcBufferCount is how many frames the pool may queue. Two is what every
	// Microsoft sample uses: one in flight for us, one for the compositor, and
	// TryGetNextFrame always hands back the newest.
	wgcBufferCount = 2
)

const (
	// wgcFirstFrameWait bounds the warm-up window in which the GDI path keeps
	// the stream alive while a fresh capture session has not produced a single
	// frame yet. Past it the session is considered broken.
	wgcFirstFrameWait = 800 * time.Millisecond
	// wgcRetryInterval is the pause before WGC is tried again after a failure
	// that is not a permanent "this machine cannot do it" (window minimised at
	// start, session closed by the compositor, ...).
	wgcRetryInterval = 2 * time.Second
	// wgcMaxFailures caps those retries; after that the target stays on GDI for
	// the rest of the capture so a broken WGC can never degrade a window that
	// used to work.
	wgcMaxFailures = 3
	// wgcBlackRunLimit is how many consecutive all-black WGC frames are
	// tolerated before GDI is asked whether it can do better. A window that is
	// genuinely black keeps WGC; only "WGC black, GDI fine" falls back.
	wgcBlackRunLimit = 20
)

// COM vtable slots. Every WinRT interface here inherits IInspectable, whose
// first own slot is 6 (IUnknown 0 QueryInterface, 1 AddRef, 2 Release,
// IInspectable 3 GetIids, 4 GetRuntimeClassName, 5 GetTrustLevel).
const (
	// IDirect3D11CaptureFrame: 6 get_Surface, 7 get_SystemRelativeTime,
	// 8 get_ContentSize.
	slotFrameGetSurface = 6

	// IDirect3D11CaptureFramePool: 6 Recreate, 7 TryGetNextFrame,
	// 8 add_FrameArrived, 9 remove_FrameArrived, 10 CreateCaptureSession,
	// 11 get_DispatcherQueue.
	slotFramePoolRecreate             = 6
	slotFramePoolTryGetNextFrame      = 7
	slotFramePoolCreateCaptureSession = 10

	// IDirect3D11CaptureFramePoolStatics/.Statics2: Create / CreateFreeThreaded
	// are both the only method, slot 6, with the same signature.
	slotFramePoolStaticsCreate = 6

	// IGraphicsCaptureItem: 6 get_DisplayName, 7 get_Size, 8 add_Closed,
	// 9 remove_Closed.
	slotCaptureItemGetSize = 7

	// IGraphicsCaptureSession: 6 StartCapture. There is no StopCapture method:
	// stopping is IClosable::Close.
	slotCaptureSessionStartCapture = 6

	// IGraphicsCaptureSession2/3: 6 the getter, 7 the setter, for
	// IsCursorCaptureEnabled and IsBorderRequired respectively.
	slotCaptureSessionPutBool = 7

	// IGraphicsCaptureSessionStatics: 6 IsSupported.
	slotCaptureSessionStaticsIsSupported = 6

	// Windows.Foundation.IClosable: 6 Close.
	slotClosableClose = 6

	// IGraphicsCaptureItemInterop (plain IUnknown): 3 CreateForWindow,
	// 4 CreateForMonitor.
	slotItemInteropCreateForWindow = 3

	// IDirect3DDxgiInterfaceAccess (plain IUnknown): 3 GetInterface.
	slotDxgiAccessGetInterface = 3
)

// WinRT runtime class names and interface IDs. IIDs are in the data segment so
// the GC never moves them while a COM call holds the pointer.
const (
	classGraphicsCaptureItem        = "Windows.Graphics.Capture.GraphicsCaptureItem"
	classDirect3D11CaptureFramePool = "Windows.Graphics.Capture.Direct3D11CaptureFramePool"
	classGraphicsCaptureSession     = "Windows.Graphics.Capture.GraphicsCaptureSession"
)

var (
	iidIGraphicsCaptureItemInterop = windows.GUID{Data1: 0x3628e81b, Data2: 0x3cac, Data3: 0x4c60, Data4: [8]byte{0xb7, 0xf4, 0x23, 0xce, 0x0e, 0x0c, 0x33, 0x56}}
	iidIGraphicsCaptureItem        = windows.GUID{Data1: 0x79c3f95b, Data2: 0x31f7, Data3: 0x4ec2, Data4: [8]byte{0xa4, 0x64, 0x63, 0x2e, 0xf5, 0xd3, 0x07, 0x60}}

	iidIDirect3D11CaptureFramePool         = windows.GUID{Data1: 0x24eb6d22, Data2: 0x1975, Data3: 0x422e, Data4: [8]byte{0x82, 0xe7, 0x78, 0x0d, 0xbd, 0x8d, 0xdf, 0x24}}
	iidIDirect3D11CaptureFramePoolStatics  = windows.GUID{Data1: 0x7784056a, Data2: 0x67aa, Data3: 0x4d53, Data4: [8]byte{0xae, 0x54, 0x10, 0x88, 0xd5, 0xa8, 0xca, 0x21}}
	iidIDirect3D11CaptureFramePoolStatics2 = windows.GUID{Data1: 0x589b103f, Data2: 0x6bbc, Data3: 0x5df5, Data4: [8]byte{0xa9, 0x91, 0x02, 0xe2, 0x8b, 0x3b, 0x66, 0xd5}}

	iidIDirect3D11CaptureFrame = windows.GUID{Data1: 0xfa50c623, Data2: 0x38da, Data3: 0x4b32, Data4: [8]byte{0xac, 0xf3, 0xfa, 0x97, 0x34, 0xad, 0x80, 0x0e}}

	iidIGraphicsCaptureSession        = windows.GUID{Data1: 0x814e42a9, Data2: 0xf70f, Data3: 0x4ad7, Data4: [8]byte{0x93, 0x9b, 0xfd, 0xdc, 0xc6, 0xeb, 0x88, 0x0d}}
	iidIGraphicsCaptureSession2       = windows.GUID{Data1: 0x2c39ae40, Data2: 0x7d2e, Data3: 0x5044, Data4: [8]byte{0x80, 0x4e, 0x8b, 0x67, 0x99, 0xd4, 0xcf, 0x9e}}
	iidIGraphicsCaptureSession3       = windows.GUID{Data1: 0xf2cdd966, Data2: 0x22ae, Data3: 0x5ea1, Data4: [8]byte{0x95, 0x96, 0x3a, 0x28, 0x93, 0x44, 0xc3, 0xbe}}
	iidIGraphicsCaptureSessionStatics = windows.GUID{Data1: 0x2224a540, Data2: 0x5974, Data3: 0x49aa, Data4: [8]byte{0xb2, 0x32, 0x08, 0x82, 0x53, 0x6f, 0x4c, 0xb5}}

	iidIClosable = windows.GUID{Data1: 0x30d5a829, Data2: 0x7fa4, Data3: 0x4026, Data4: [8]byte{0x83, 0xbb, 0xd7, 0x5b, 0xae, 0x4e, 0xa9, 0x9e}}

	// IDirect3DDxgiInterfaceAccess turns an IDirect3DSurface into the underlying
	// ID3D11Texture2D; IDXGIDevice is the bridge from ID3D11Device to the WinRT
	// IDirect3DDevice the frame pool wants.
	iidIDirect3DDxgiInterfaceAccess = windows.GUID{Data1: 0xa9b3d012, Data2: 0x3df2, Data3: 0x4ee3, Data4: [8]byte{0xb8, 0xd1, 0x86, 0x95, 0xf4, 0x57, 0xd3, 0xc1}}
	iidIDXGIDevice                  = windows.GUID{Data1: 0x54ec77fa, Data2: 0x1377, Data3: 0x44e6, Data4: [8]byte{0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c}}
)

var (
	combase = windows.NewLazySystemDLL("combase.dll")

	procRoInitialize           = combase.NewProc("RoInitialize")
	procRoUninitialize         = combase.NewProc("RoUninitialize")
	procRoGetActivationFactory = combase.NewProc("RoGetActivationFactory")
	procWindowsCreateString    = combase.NewProc("WindowsCreateString")
	procWindowsDeleteString    = combase.NewProc("WindowsDeleteString")

	// CreateDirect3D11DeviceFromDXGIDevice lives in d3d11.dll and is what wraps
	// a raw ID3D11Device into the WinRT IDirect3DDevice the capture frame pool
	// expects. d3d11DLL itself is declared next to the duplicator.
	procCreateDirect3D11DeviceFromDXGIDevice = d3d11DLL.NewProc("CreateDirect3D11DeviceFromDXGIDevice")
)

var (
	// errWGCUnavailable means this machine, session or window cannot use WGC at
	// all (no combase/WinRT, capture disabled by policy, window not capturable,
	// no D3D11 device). The caller must stay on GDI and must not keep retrying.
	errWGCUnavailable = errors.New("screencap: Windows.Graphics.Capture unavailable")

	// errWGCStale marks a capture that broke while running (session closed,
	// device removed, window closed or resized under us, no frames at all) and
	// should be rebuilt once instead of ending the stream.
	errWGCStale = errors.New("screencap: Windows.Graphics.Capture needs a rebuild")
)

// winrtError is a failed HRESULT from a WinRT/COM call.
type winrtError struct {
	op    string
	hr    uintptr
	retry bool
}

func (e *winrtError) Error() string {
	return fmt.Sprintf("screencap: %s failed: %s (0x%08x)", e.op, winrtResultName(e.hr), uint32(e.hr))
}

func (e *winrtError) Unwrap() error {
	if e.retry {
		return errWGCStale
	}
	return nil
}

// winrtResultName names the HRESULTs worth naming; everything else prints as
// hex.
func winrtResultName(hr uintptr) string {
	switch uint32(hr) {
	case 0x80004005:
		return "E_FAIL"
	case 0x80004002:
		return "E_NOINTERFACE"
	case 0x80004003:
		return "E_POINTER"
	case 0x80070057:
		return "E_INVALIDARG"
	case 0x80070005:
		return "E_ACCESSDENIED"
	case 0x80040154:
		return "REGDB_E_CLASSNOTREG"
	case 0x800401f0:
		return "CO_E_NOTINITIALIZED"
	case 0x80010106:
		return "RPC_E_CHANGED_MODE"
	case 0x8000000e:
		return "E_ILLEGAL_METHOD_CALL"
	case 0x80000013:
		return "RO_E_CLOSED"
	}
	return "HRESULT"
}

// sizeInt32 is Windows.Graphics.SizeInt32.
type sizeInt32 struct {
	Width  int32
	Height int32
}

// --- WinRT helpers ----------------------------------------------------------

// winrtHString creates an HSTRING holding s. The caller deletes it.
func winrtHString(s string) (uintptr, error) {
	src, err := windows.UTF16FromString(s)
	if err != nil {
		return 0, fmt.Errorf("screencap: HSTRING %q: %w", s, err)
	}
	var h uintptr
	hr, _, _ := procWindowsCreateString.Call(
		uintptr(unsafe.Pointer(&src[0])),
		uintptr(len(src)-1),
		uintptr(unsafe.Pointer(&h)),
	)
	if failed(hr) {
		return 0, &winrtError{op: "WindowsCreateString(" + s + ")", hr: hr}
	}
	return h, nil
}

// roGetActivationFactory returns the activation factory for a WinRT runtime
// class, queried for iid (one of its static interfaces).
func roGetActivationFactory(class string, iid *windows.GUID) (uintptr, error) {
	if err := procRoGetActivationFactory.Find(); err != nil {
		return 0, fmt.Errorf("%w: combase.dll!RoGetActivationFactory: %v", errWGCUnavailable, err)
	}
	if err := procWindowsCreateString.Find(); err != nil {
		return 0, fmt.Errorf("%w: combase.dll!WindowsCreateString: %v", errWGCUnavailable, err)
	}
	h, err := winrtHString(class)
	if err != nil {
		return 0, err
	}
	defer func() {
		if procWindowsDeleteString.Find() == nil {
			procWindowsDeleteString.Call(h)
		}
	}()

	var factory uintptr
	hr, _, _ := procRoGetActivationFactory.Call(
		h,
		uintptr(unsafe.Pointer(iid)),
		uintptr(unsafe.Pointer(&factory)),
	)
	if failed(hr) {
		return 0, &winrtError{op: "RoGetActivationFactory(" + class + ")", hr: hr}
	}
	if factory == 0 {
		return 0, fmt.Errorf("screencap: RoGetActivationFactory(%s) returned a nil factory", class)
	}
	return factory, nil
}

// dropObject closes a WinRT object through IClosable when it implements it and
// then drops the reference. Release alone is not enough for the capture session
// (Close is what stops the capture) or for a frame (its buffer only returns to
// the pool on Close, and an unclosed frame starves the pool after a couple of
// frames).
func dropObject(obj uintptr) {
	if obj == 0 {
		return
	}
	if closable, err := dxQueryInterface(obj, &iidIClosable, "IClosable"); err == nil {
		dxCall(closable, slotClosableClose)
		dxRelease(closable)
	}
	dxRelease(obj)
}

// wgcSupported asks GraphicsCaptureSession::IsSupported, which is how Windows
// reports that window capture is switched off (group policy, unsupported
// session, no GPU feature level).
func wgcSupported() bool {
	factory, err := roGetActivationFactory(classGraphicsCaptureSession, &iidIGraphicsCaptureSessionStatics)
	if err != nil {
		return false
	}
	defer dxRelease(factory)

	var supported uint32 // WinRT boolean is one byte; four keep the write in bounds
	hr := dxCall(factory, slotCaptureSessionStaticsIsSupported, uintptr(unsafe.Pointer(&supported)))
	if failed(hr) {
		return false
	}
	return supported != 0
}

// packSize packs the 8-byte SizeInt32 into the single register the x64 ABI uses
// for a struct of that size (little endian, so Width lands at offset 0).
func packSize(size sizeInt32) uintptr {
	return uintptr(uint32(size.Width)) | uintptr(uint32(size.Height))<<32
}

// --- capture session -------------------------------------------------------

// wgcCapturer owns one Windows.Graphics.Capture session for one window.
type wgcCapturer struct {
	hwnd uintptr

	device    uintptr // ID3D11Device
	context   uintptr // ID3D11DeviceContext (immediate)
	d3dDevice uintptr // IDirect3DDevice: WinRT wrapper around device

	item    uintptr // IGraphicsCaptureItem
	pool    uintptr // IDirect3D11CaptureFramePool
	session uintptr // IGraphicsCaptureSession

	staging     uintptr // ID3D11Texture2D, D3D11_USAGE_STAGING, CPU read
	stageW      int
	stageH      int
	stageFormat uint32

	// poolW/poolH is the item size the pool was last created/recreated for.
	poolW int
	poolH int

	img *image.RGBA

	// gpu 把窗口帧直接转成 NV12；建不起来时整场退回 CPU 路径。
	gpu gpuConverter

	comInitialized bool
	opened         time.Time
	delivered      int // frames handed to the pipeline
}

// newWGCCapturer opens a capture session for hwnd. It returns an error wrapped
// in errWGCUnavailable when the machine or the window cannot be captured with
// WGC; the caller then keeps using GDI.
func newWGCCapturer(hwnd uintptr) (*wgcCapturer, error) {
	w := &wgcCapturer{hwnd: hwnd}
	if err := w.open(); err != nil {
		w.close()
		return nil, err
	}
	return w, nil
}

func (w *wgcCapturer) open() error {
	if err := w.initCOM(); err != nil {
		return err
	}
	if !wgcSupported() {
		return fmt.Errorf("%w: GraphicsCaptureSession::IsSupported reports false", errWGCUnavailable)
	}

	// One D3D11 device drives both the frame pool and the staging read-back.
	// dxgiCreateDevice creates it with D3D11_CREATE_DEVICE_BGRA_SUPPORT on the
	// default adapter; WGC copies across adapters when the window lives on
	// another GPU, so picking the default one is safe.
	device, context, err := dxgiCreateDevice(0)
	if err != nil {
		return fmt.Errorf("%w: %v", errWGCUnavailable, err)
	}
	w.device, w.context = device, context

	dxgiDevice, err := dxQueryInterface(device, &iidIDXGIDevice, "IDXGIDevice")
	if err != nil {
		return fmt.Errorf("%w: %v", errWGCUnavailable, err)
	}
	var d3dDevice uintptr
	hr, _, _ := procCreateDirect3D11DeviceFromDXGIDevice.Call(
		dxgiDevice,
		uintptr(unsafe.Pointer(&d3dDevice)),
	)
	dxRelease(dxgiDevice)
	if failed(hr) || d3dDevice == 0 {
		return fmt.Errorf("%w: CreateDirect3D11DeviceFromDXGIDevice: %s", errWGCUnavailable, winrtResultName(hr))
	}
	w.d3dDevice = d3dDevice

	interop, err := roGetActivationFactory(classGraphicsCaptureItem, &iidIGraphicsCaptureItemInterop)
	if err != nil {
		return fmt.Errorf("%w: %v", errWGCUnavailable, err)
	}
	var item uintptr
	hr = dxCall(interop, slotItemInteropCreateForWindow,
		w.hwnd,
		uintptr(unsafe.Pointer(&iidIGraphicsCaptureItem)),
		uintptr(unsafe.Pointer(&item)),
	)
	dxRelease(interop)
	if failed(hr) || item == 0 {
		switch uint32(hr) {
		case errorInvalidArg, errorAccessDenied:
			return fmt.Errorf("%w: CreateForWindow(0x%x): %s", errWGCUnavailable, w.hwnd, winrtResultName(hr))
		}
		return &winrtError{op: "IGraphicsCaptureItemInterop::CreateForWindow", hr: hr, retry: true}
	}
	w.item = item

	size, err := w.itemSize()
	if err != nil {
		return err
	}
	if size.Width <= 0 || size.Height <= 0 {
		// Minimised or not composited yet: retry later, GDI covers meanwhile.
		return fmt.Errorf("screencap: window 0x%x has no capturable size (%dx%d)", w.hwnd, size.Width, size.Height)
	}
	if err := w.createPool(size); err != nil {
		return err
	}

	var session uintptr
	if hr := dxCall(w.pool, slotFramePoolCreateCaptureSession, w.item, uintptr(unsafe.Pointer(&session))); failed(hr) || session == 0 {
		return &winrtError{op: "IDirect3D11CaptureFramePool::CreateCaptureSession", hr: hr, retry: true}
	}
	w.session = session
	if hr := dxCall(session, slotCaptureSessionStartCapture); failed(hr) {
		return &winrtError{op: "IGraphicsCaptureSession::StartCapture", hr: hr, retry: true}
	}
	w.tuneSession(session)
	w.opened = time.Now()
	return nil
}

// initCOM enters the multithreaded apartment on the calling (capture) thread.
func (w *wgcCapturer) initCOM() error {
	for _, p := range []*windows.LazyProc{
		procRoInitialize, procRoUninitialize, procRoGetActivationFactory,
		procWindowsCreateString, procWindowsDeleteString,
	} {
		if err := p.Find(); err != nil {
			return fmt.Errorf("%w: combase.dll: %v", errWGCUnavailable, err)
		}
	}
	if err := procCreateDirect3D11DeviceFromDXGIDevice.Find(); err != nil {
		return fmt.Errorf("%w: d3d11.dll!CreateDirect3D11DeviceFromDXGIDevice: %v", errWGCUnavailable, err)
	}

	hr, _, _ := procRoInitialize.Call(roInitMultithreaded)
	switch uint32(hr) {
	case 0: // S_OK: this thread owns the apartment.
		w.comInitialized = true
	case roSFalse: // already initialised here, nothing to balance
	case rpcChangedMode: // host thread is in another apartment; agile objects still work
	default:
		return fmt.Errorf("%w: RoInitialize: %s", errWGCUnavailable, winrtResultName(hr))
	}
	return nil
}

// tuneSession turns off the pieces of WGC that would show up in the stream: the
// mouse cursor (the GDI path never captured it) and, on Windows 11, the yellow
// "you are being captured" border. Both are best effort: the interfaces only
// exist on newer builds and the border can be forced on by policy, so a failure
// here must never fail the capture.
func (w *wgcCapturer) tuneSession(session uintptr) {
	if iface, err := dxQueryInterface(session, &iidIGraphicsCaptureSession2, "IGraphicsCaptureSession2"); err == nil {
		dxCall(iface, slotCaptureSessionPutBool, 0) // IsCursorCaptureEnabled = false
		dxRelease(iface)
	}
	if iface, err := dxQueryInterface(session, &iidIGraphicsCaptureSession3, "IGraphicsCaptureSession3"); err == nil {
		dxCall(iface, slotCaptureSessionPutBool, 0) // IsBorderRequired = false
		dxRelease(iface)
	}
}

// createPool creates the frame pool and remembers the size it was created for.
func (w *wgcCapturer) createPool(size sizeInt32) error {
	// CreateFreeThreaded (contract 7, Windows 10 1803+) is what lets
	// TryGetNextFrame be called from the capture thread that created nothing on
	// the UI side. On older builds fall back to Create, which is fine here too:
	// this very thread created the pool and is the one polling it.
	factory, err := roGetActivationFactory(classDirect3D11CaptureFramePool, &iidIDirect3D11CaptureFramePoolStatics2)
	if err != nil {
		factory, err = roGetActivationFactory(classDirect3D11CaptureFramePool, &iidIDirect3D11CaptureFramePoolStatics)
	}
	if err != nil {
		return fmt.Errorf("%w: %v", errWGCUnavailable, err)
	}

	var pool uintptr
	hr := dxCall(factory, slotFramePoolStaticsCreate,
		w.d3dDevice,
		uintptr(dxgiFormatB8G8R8A8UNorm),
		wgcBufferCount,
		packSize(size),
		uintptr(unsafe.Pointer(&pool)),
	)
	dxRelease(factory)
	if failed(hr) || pool == 0 {
		return &winrtError{op: "IDirect3D11CaptureFramePoolStatics::Create", hr: hr, retry: true}
	}
	w.pool = pool
	w.poolW, w.poolH = int(size.Width), int(size.Height)
	return nil
}

// recreatePool tells the existing pool about a new item size. A resized window
// keeps its old buffers otherwise, and the stream would show a stale crop.
func (w *wgcCapturer) recreatePool(size sizeInt32) error {
	if w.pool == 0 {
		return errWGCStale
	}
	hr := dxCall(w.pool, slotFramePoolRecreate,
		w.d3dDevice,
		uintptr(dxgiFormatB8G8R8A8UNorm),
		wgcBufferCount,
		packSize(size),
	)
	if failed(hr) {
		return &winrtError{op: "IDirect3D11CaptureFramePool::Recreate", hr: hr, retry: true}
	}
	w.poolW, w.poolH = int(size.Width), int(size.Height)
	return nil
}

func (w *wgcCapturer) itemSize() (sizeInt32, error) {
	var size sizeInt32
	if hr := dxCall(w.item, slotCaptureItemGetSize, uintptr(unsafe.Pointer(&size))); failed(hr) {
		return size, &winrtError{op: "IGraphicsCaptureItem::get_Size", hr: hr, retry: true}
	}
	return size, nil
}

// grab returns the newest frame the pool holds, or errFrameSkipped when the
// window has not produced one since the previous call (nothing changed on
// screen, minimised window, ...). The pipeline answers errFrameSkipped by
// re-sending the previous frame, exactly like the DXGI path.
func (w *wgcCapturer) grab() (*image.RGBA, error) {
	var img *image.RGBA
	err := w.withFrame(func(tex uintptr, desc *d3d11Texture2DDesc) error {
		if err := w.ensureStaging(desc); err != nil {
			return err
		}
		// CopyResource returns void, so its RAX is not an HRESULT and must not be
		// read as one; a removed device surfaces in the Map below.
		dxCall(w.context, slotContextCopyResource, w.staging, tex)

		var mapped d3d11MappedSubresource
		if hr := dxCall(w.context, slotContextMap,
			w.staging, 0, d3d11MapRead, 0,
			uintptr(unsafe.Pointer(&mapped)),
		); failed(hr) {
			return &winrtError{op: "ID3D11DeviceContext::Map", hr: hr, retry: true}
		}
		defer dxCall(w.context, slotContextUnmap, w.staging, 0)
		if mapped.Data == nil {
			return errors.New("screencap: D3D11 Map returned no data")
		}
		w.delivered++
		img = w.readPixels(&mapped, int(desc.Width), int(desc.Height))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return img, nil
}

// grabPayload returns the newest frame as an NV12 wire payload, converted and
// scaled on the GPU. The payload is reused between calls.
func (w *wgcCapturer) grabPayload(maxWidth int) ([]byte, error) {
	var payload []byte
	err := w.withFrame(func(tex uintptr, desc *d3d11Texture2DDesc) error {
		out, err := w.gpu.convert(w.device, w.context, tex, int(desc.Width), int(desc.Height), maxWidth)
		if err != nil {
			return err
		}
		w.delivered++
		payload = out
		return nil
	})
	if err != nil {
		return nil, err
	}
	return payload, nil
}

// withFrame waits for the pool's newest frame and runs fn on its texture. The
// frame is closed and released on every path: a frame that is only released
// starves the pool after wgcBufferCount frames.
func (w *wgcCapturer) withFrame(fn func(tex uintptr, desc *d3d11Texture2DDesc) error) error {
	if w.pool == 0 {
		return errWGCStale
	}
	// A resize has to reach the pool explicitly; frames of the old size would
	// otherwise keep coming.
	if size, err := w.itemSize(); err == nil {
		if size.Width > 0 && size.Height > 0 && (int(size.Width) != w.poolW || int(size.Height) != w.poolH) {
			if err := w.recreatePool(size); err != nil {
				return err
			}
		}
	}

	var frame uintptr
	if hr := dxCall(w.pool, slotFramePoolTryGetNextFrame, uintptr(unsafe.Pointer(&frame))); failed(hr) {
		return &winrtError{op: "IDirect3D11CaptureFramePool::TryGetNextFrame", hr: hr, retry: true}
	}
	if frame == 0 {
		if w.delivered == 0 && time.Since(w.opened) > wgcFirstFrameWait {
			return fmt.Errorf("%w: no frame within %v of StartCapture", errWGCStale, wgcFirstFrameWait)
		}
		return errFrameSkipped
	}
	defer dxRelease(frame)
	if closable, err := dxQueryInterface(frame, &iidIClosable, "IClosable"); err == nil {
		defer dxRelease(closable)
		defer dxCall(closable, slotClosableClose)
	}

	var surface uintptr
	if hr := dxCall(frame, slotFrameGetSurface, uintptr(unsafe.Pointer(&surface))); failed(hr) || surface == 0 {
		return &winrtError{op: "IDirect3D11CaptureFrame::get_Surface", hr: hr, retry: true}
	}
	defer dxRelease(surface)

	access, err := dxQueryInterface(surface, &iidIDirect3DDxgiInterfaceAccess, "IDirect3DDxgiInterfaceAccess")
	if err != nil {
		return fmt.Errorf("%w: %v", errWGCStale, err)
	}
	defer dxRelease(access)

	var tex uintptr
	if hr := dxCall(access, slotDxgiAccessGetInterface,
		uintptr(unsafe.Pointer(&iidID3D11Texture2D)),
		uintptr(unsafe.Pointer(&tex)),
	); failed(hr) || tex == 0 {
		return &winrtError{op: "IDirect3DDxgiInterfaceAccess::GetInterface", hr: hr, retry: true}
	}
	defer dxRelease(tex)

	var desc d3d11Texture2DDesc
	dxCall(tex, slotTexture2DGetDesc, uintptr(unsafe.Pointer(&desc)))
	if desc.Format != dxgiFormatB8G8R8A8UNorm {
		// The pool was created for B8G8R8A8, so anything else means the
		// compositor changed the format under us.
		return fmt.Errorf("screencap: WGC frame format %d is not DXGI_FORMAT_B8G8R8A8_UNORM", desc.Format)
	}
	if desc.Width == 0 || desc.Height == 0 {
		return errFrameSkipped
	}
	return fn(tex, &desc)
}

// ensureStaging (re)creates the CPU-readable texture the frame is copied into.
func (w *wgcCapturer) ensureStaging(desc *d3d11Texture2DDesc) error {
	if w.staging != 0 && w.stageW == int(desc.Width) && w.stageH == int(desc.Height) && w.stageFormat == desc.Format {
		return nil
	}
	dxRelease(w.staging)
	w.staging = 0
	w.stageW, w.stageH, w.stageFormat = 0, 0, 0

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
	if hr := dxCall(w.device, slotDeviceCreateTexture2D, uintptr(unsafe.Pointer(&sd)), 0, uintptr(unsafe.Pointer(&tex))); failed(hr) {
		return &winrtError{op: "ID3D11Device::CreateTexture2D", hr: hr, retry: true}
	}
	w.staging = tex
	w.stageW, w.stageH, w.stageFormat = int(desc.Width), int(desc.Height), desc.Format
	return nil
}

// readPixels copies the mapped staging texture into the reused RGBA image,
// honouring a RowPitch that is not 4*Width, and swaps BGRA to RGBA in place.
func (w *wgcCapturer) readPixels(mapped *d3d11MappedSubresource, width, height int) *image.RGBA {
	if w.img == nil || w.img.Bounds().Dx() != width || w.img.Bounds().Dy() != height {
		w.img = image.NewRGBA(image.Rect(0, 0, width, height))
	}
	rowPitch := int(mapped.RowPitch)
	// RowPitch*Height is exactly what a 2D staging texture maps, so the slice
	// never reaches past the mapping even when the driver pads rows.
	src := unsafe.Slice((*byte)(mapped.Data), rowPitch*height)
	dst := w.img.Pix
	if rowPitch == width*4 {
		copy(dst, src)
	} else {
		row := width * 4
		for y := 0; y < height; y++ {
			copy(dst[y*row:(y+1)*row], src[y*rowPitch:])
		}
	}
	swapBGRA(dst)
	return w.img
}

// close stops the capture and releases every COM object. It is safe to call
// more than once and must run on the thread that opened the capturer (that is
// where the apartment was entered).
func (w *wgcCapturer) close() {
	dropObject(w.session) // Close on the session is what stops the capture
	dropObject(w.pool)
	// 转换器绑在这块 device 上，必须先于 device 释放。
	w.gpu.close()
	dxRelease(w.item)
	dxRelease(w.staging)
	dxRelease(w.d3dDevice)
	dxRelease(w.context)
	dxRelease(w.device)

	hwnd := w.hwnd
	initialized := w.comInitialized
	*w = wgcCapturer{hwnd: hwnd}
	if initialized {
		procRoUninitialize.Call()
	}
}

// --- WGC / GDI selection ---------------------------------------------------

// wgcState decides, frame by frame, whether a window target is served by WGC or
// by the GDI fallback. It lives on the capture goroutine only.
type wgcState struct {
	cap      *wgcCapturer
	disabled bool // WGC gave up for the rest of this capture
	retryAt  time.Time
	failures int
	// strict means the user picked WGC in 捕获设置: no GDI fallback, so a
	// failure reaches the page as an error instead of a silent black window.
	strict bool

	sawContent bool // WGC produced at least one non-black frame
	blackRun   int
	lastErr    error
}

// grab captures one window frame, preferring WGC.
//
// The invariants that make this safe for windows that already worked:
//   - every failure path falls through to the GDI implementation in the same
//     tick, so a frame is still produced;
//   - while a fresh session has not delivered anything, GDI keeps the stream
//     alive;
//   - WGC is only abandoned permanently after repeated failures, or when it
//     returns black frames while GDI returns real ones.
func (s *wgcState) grab(c *capturer) (*image.RGBA, error) {
	// fallback is what every failure path returns; in strict mode there is no
	// GDI to fall back to, so the error itself is the frame's answer.
	fallback := func(err error) (*image.RGBA, error) {
		if s.strict && err != nil {
			return nil, err
		}
		return c.grabWindowGDI()
	}
	if s.disabled {
		if s.strict {
			return nil, fmt.Errorf("screencap: Windows Graphics Capture unavailable: %w", s.lastErr)
		}
		return c.grabWindowGDI()
	}
	if s.cap == nil {
		if time.Now().Before(s.retryAt) {
			return nil, errFrameSkipped
		}
		cap, err := newWGCCapturer(c.hwnd)
		if err != nil {
			s.noteFailure(err)
			return fallback(err)
		}
		s.cap = cap
	}

	img, err := s.cap.grab()
	switch {
	case err == nil:
		s.failures = 0
		if !s.sawContent {
			if !isBlack(img) {
				s.sawContent = true
			} else {
				s.blackRun++
				if s.blackRun >= wgcBlackRunLimit {
					// Only give up when the old path actually has something to
					// show; a window that is genuinely black (a video player, a
					// blank page) keeps WGC and its much better frame rate.
					if gdi, gdiErr := c.grabWindowGDI(); !s.strict && gdiErr == nil && !isBlack(gdi) {
						s.sawContent = true
						s.shutdown()
						return gdi, nil
					}
					s.blackRun = 0
				}
			}
		}
		return img, nil
	case errors.Is(err, errFrameSkipped):
		if s.cap.delivered == 0 && !s.strict {
			// Warm-up: WGC has not proved itself yet, keep the frames flowing
			// through the path that always worked.
			return c.grabWindowGDI()
		}
		return nil, errFrameSkipped
	}

	s.noteFailure(err)
	s.shutdown()
	return fallback(err)
}

// grabPayload is grab() for the GPU path: the frame comes back already
// converted to NV12. There is no GDI equivalent of a payload, so every case
// that would fall back to GDI in grab() returns errGPUFallback here instead:
// the caller then finishes the capture on the CPU path, which is what that
// fallback amounts to - just once instead of once per frame.
func (s *wgcState) grabPayload(c *capturer, maxWidth int) ([]byte, error) {
	if s.disabled {
		if s.strict {
			return nil, fmt.Errorf("screencap: Windows Graphics Capture unavailable: %w", s.lastErr)
		}
		return nil, fmt.Errorf("%w: WGC is disabled for this target", errGPUFallback)
	}
	if s.cap == nil {
		if time.Now().Before(s.retryAt) {
			return nil, errFrameSkipped
		}
		cap, err := newWGCCapturer(c.hwnd)
		if err != nil {
			s.noteFailure(err)
			if s.strict {
				return nil, err
			}
			return nil, fmt.Errorf("%w: %v", errGPUFallback, err)
		}
		s.cap = cap
	}

	payload, err := s.cap.grabPayload(maxWidth)
	switch {
	case err == nil:
		s.failures = 0
		if !s.sawContent {
			if !nv12Dark(payload) {
				s.sawContent = true
			} else {
				s.blackRun++
				if s.blackRun >= wgcBlackRunLimit {
					// Only give up when the old path actually has something to
					// show; a window that is genuinely black keeps WGC.
					if gdi, gdiErr := c.grabWindowGDI(); !s.strict && gdiErr == nil && !isBlack(gdi) {
						s.sawContent = true
						s.shutdown()
						return nil, fmt.Errorf("%w: WGC keeps returning black frames", errGPUFallback)
					}
					s.blackRun = 0
				}
			}
		}
		return payload, nil
	case errors.Is(err, errFrameSkipped):
		// Warm-up: WGC has not produced a frame yet. grab() bridges that gap
		// with GDI frames; here the pipeline simply repeats the previous payload
		// until either WGC delivers or the warm-up window closes.
		if s.cap.delivered == 0 && !s.strict && time.Since(s.cap.opened) > wgcFirstFrameWait {
			s.shutdown()
			return nil, fmt.Errorf("%w: WGC delivered no frame within %v", errGPUFallback, wgcFirstFrameWait)
		}
		return nil, errFrameSkipped
	}

	s.noteFailure(err)
	s.shutdown()
	if s.strict {
		return nil, err
	}
	return nil, fmt.Errorf("%w: %v", errGPUFallback, err)
}

// noteFailure records one broken WGC attempt and decides when to stop trying.
func (s *wgcState) noteFailure(err error) {
	if err != nil {
		s.lastErr = err
	}
	if errors.Is(err, errWGCUnavailable) {
		s.disabled = true
		return
	}
	s.failures++
	if s.failures >= wgcMaxFailures {
		s.disabled = true
		return
	}
	s.retryAt = time.Now().Add(wgcRetryInterval)
}

// shutdown closes the current session but keeps the WGC path retryable.
func (s *wgcState) shutdown() {
	if s.cap != nil {
		s.cap.close()
		s.cap = nil
	}
	s.blackRun = 0
}

// rearm 把「整场放弃」的状态清掉，让下一次 grabPayload 重新开一个会话。
//
// noteFailure 攒够 wgcMaxFailures 次（或遇到 errWGCUnavailable）就会把 WGC
// 标成 disabled，以前这意味着采集剩下的时间都在 CPU 通路上。现在 GPU 通路
// 会退避重试，但如果不把 disabled 清掉，重试只会立刻拿到同一个错误——所以
// captureFrames 在每次 GPU 失败后调它。
func (s *wgcState) rearm() {
	s.shutdown()
	s.disabled = false
	s.failures = 0
	s.lastErr = nil
	s.retryAt = time.Time{}
}

// close releases the WGC path for good; the capture goroutine calls it when it
// is about to exit so the apartment is left on the thread that entered it.
func (s *wgcState) close() {
	s.shutdown()
	s.disabled = true
}

// Compile-time layout checks: a wrong field would be corrupted inside a COM
// call rather than return an error.
var (
	_ = [1]struct{}{}[unsafe.Sizeof(sizeInt32{})-8]
	_ = [1]struct{}{}[unsafe.Offsetof(sizeInt32{}.Height)-4]
)
