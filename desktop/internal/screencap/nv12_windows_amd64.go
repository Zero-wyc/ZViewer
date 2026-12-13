//go:build windows && amd64

package screencap

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// This file moves a captured frame's colour conversion and scaling onto the
// GPU with a D3D11 video processor: the desktop image (BGRA) goes in, an NV12
// image already at the requested size comes out, and only the NV12 planes are
// read back.
//
// The CPU path this replaces spent ~10.5ms per 1080p frame in BGRA->I420 alone
// (80% of the whole capture cost), plus ~1.3ms swapping B and R and ~0.9ms
// copying the RGBA buffer twice; that capped 1080p60 at ~0.8 CPU cores and made
// a 4K desktop cost a 28ms box filter per frame. The video processor does the
// same work on the GPU in well under a millisecond and scales while doing it.
// NV12 is also the cheapest read-back: 1.5 bytes per pixel instead of 4.
//
// Everything here is raw COM through syscall.SyscallN like the rest of the
// package: no cgo, no new dependency. The converter is NOT safe for concurrent
// use and must be driven from the capture goroutine that owns device/context,
// because the D3D11 immediate context is single-threaded.

// COM vtable slots for the video interfaces, counted from IUnknown. Read off
// the SDK headers (um/d3d11.h), the C-style macro lists in file order.
const (
	// ID3D11VideoDevice : IUnknown -> 3 CreateVideoDecoder,
	// 4 CreateVideoProcessor, 5 CreateAuthenticatedChannel,
	// 6 CreateCryptoSession, 7 CreateVideoDecoderOutputView,
	// 8 CreateVideoProcessorInputView (pResource, pEnum, pDesc, ppView),
	// 9 CreateVideoProcessorOutputView (pResource, pEnum, pDesc, ppView),
	// 10 CreateVideoProcessorEnumerator.
	slotVideoDeviceCreateProcessor     = 4
	slotVideoDeviceCreateInputView     = 8
	slotVideoDeviceCreateOutputView    = 9
	slotVideoDeviceCreateProcessorEnum = 10

	// ID3D11VideoProcessorEnumerator -> 8 CheckVideoProcessorFormat.
	slotVideoProcessorEnumCheckFormat = 8

	// ID3D11VideoContext: IUnknown 0-2, ID3D11DeviceChild 3-6,
	// 7-12 decoder entry points, 13-19 VideoProcessorSetOutput*,
	// 20-26 VideoProcessorGetOutput*, 27-39 VideoProcessorSetStream*,
	// 40-52 VideoProcessorGetStream*, 53 VideoProcessorBlt.
	slotVideoContextSetOutputColorSpace  = 15
	slotVideoContextSetStreamFrameFormat = 27
	slotVideoContextSetStreamColorSpace  = 28
	slotVideoContextSetStreamSourceRect  = 30
	slotVideoContextSetStreamDestRect    = 31
	slotVideoContextBlt                  = 53

	// ID3D11DeviceContext::UpdateSubresource 紧跟在 CopyResource(47) 后面。
	// 只有 BitBlt 通路用得着：那一帧的像素还在系统内存（DIB 区）里，直接
	// 写进输入纹理，省掉先把内存拷成一张显存纹理的那趟 8.3MB CopyResource。
	slotContextUpdateSubresource = 48
)

const (
	dxgiFormatNV12 = 103

	d3d11UsageDefault = 0
	// D3D11_BIND_RENDER_TARGET 是 0x20（0x1 是 VERTEX_BUFFER，纹理绑它会 E_INVALIDARG）。
	d3d11BindRenderTarget = 0x20

	// A video processor input view can only be made on a resource with a
	// decoder/encoder/render-target/UAV bind flag, which a DXGI desktop texture
	// does not have - hence the private BGRA texture every frame is copied
	// into before the blit.
	d3d11VideoFrameFormatProgressive = 0
	d3d11VideoUsagePlaybackNormal    = 0

	d3d11VideoProcessorFormatSupportInput  = 0x1
	d3d11VideoProcessorFormatSupportOutput = 0x2

	// D3D11_VIDEO_PROCESSOR_COLOR_SPACE: Usage:1 RGB_Range:1 YCbCr_Matrix:1
	// YCbCr_xvYCC:1 Nominal_Range:2 Reserved:26, packed into one UINT.
	//
	// Input is the desktop: full-range RGB (RGB_Range=0) over 0-255
	// (Nominal_Range=2). Output keeps the BT.601 limited-range YCbCr the CPU
	// encoder used (YCbCr_Matrix=0, Nominal_Range=1), so the WebView decoder
	// sees the same numbers as before.
	colorSpaceInput  = (0 << 1) | (0 << 2) | (0 << 3) | (2 << 4) // RGB full, 0-255
	colorSpaceOutput = (0 << 1) | (0 << 2) | (0 << 3) | (1 << 4) // BT.601, 16-235
)

var (
	iidID3D11VideoDevice  = windows.GUID{Data1: 0x10EC4D5B, Data2: 0x975A, Data3: 0x4689, Data4: [8]byte{0xB9, 0xE4, 0xD0, 0xAA, 0xC3, 0x0F, 0xE3, 0x33}}
	iidID3D11VideoContext = windows.GUID{Data1: 0x61F21C45, Data2: 0x3C0E, Data3: 0x4a74, Data4: [8]byte{0x9C, 0xEA, 0x67, 0x10, 0x0D, 0x9A, 0xD5, 0xE4}}
)

// --- SDK structures for the video processor ---------------------------------

// D3D11_VIDEO_PROCESSOR_CONTENT_DESC (40 bytes).
type videoProcessorContentDesc struct {
	InputFrameFormat uint32
	InputFrameRate   dxgiRational
	InputWidth       uint32
	InputHeight      uint32
	OutputFrameRate  dxgiRational
	OutputWidth      uint32
	OutputHeight     uint32
	Usage            uint32
}

// D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC (16 bytes: the union holds
// D3D11_TEX2D_VPIV{ MipSlice, ArraySlice }).
type videoProcessorInputViewDesc struct {
	FourCC        uint32
	ViewDimension uint32
	MipSlice      uint32
	ArraySlice    uint32
}

// D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC (8 bytes).
type videoProcessorOutputViewDesc struct {
	ViewDimension uint32
	MipSlice      uint32
}

// D3D11_VIDEO_PROCESSOR_STREAM (72 bytes on amd64: five UINTs, four bytes of
// padding, then six pointers, all nil except the one input surface).
type videoProcessorStream struct {
	Enable              int32
	OutputIndex         uint32
	InputFrameOrField   uint32
	PastFrames          uint32
	FutureFrames        uint32
	PastSurfaces        uintptr
	InputSurface        uintptr
	FutureSurfaces      uintptr
	PastSurfacesRight   uintptr
	InputSurfaceRight   uintptr
	FutureSurfacesRight uintptr
}

var (
	_ = [1]struct{}{}[unsafe.Sizeof(videoProcessorContentDesc{})-40]
	_ = [1]struct{}{}[unsafe.Sizeof(videoProcessorInputViewDesc{})-16]
	_ = [1]struct{}{}[unsafe.Sizeof(videoProcessorOutputViewDesc{})-8]
	_ = [1]struct{}{}[unsafe.Sizeof(videoProcessorStream{})-72]
	_ = [1]struct{}{}[unsafe.Offsetof(videoProcessorStream{}.InputSurface)-32]
)

// --- converter ---------------------------------------------------------------

// nv12Converter turns a BGRA texture into a wire-format NV12 payload through
// the GPU. Every texture and view is allocated once per source/target size and
// reused, so steady-state conversion allocates nothing in the frame loop.
type nv12Converter struct {
	device  uintptr // ID3D11Device
	context uintptr // ID3D11DeviceContext (immediate)
	video   uintptr // ID3D11VideoDevice
	vc      uintptr // ID3D11VideoContext

	enum      uintptr // ID3D11VideoProcessorEnumerator
	processor uintptr // ID3D11VideoProcessor

	inTex   uintptr // BGRA, RENDER_TARGET bind (required for an input view)
	inView  uintptr // ID3D11VideoProcessorInputView
	outTex  uintptr // NV12, RENDER_TARGET bind
	outView uintptr // ID3D11VideoProcessorOutputView
	staging uintptr // NV12, D3D11_USAGE_STAGING + CPU read

	inW, inH   int
	outW, outH int

	// payload is the last converted frame: 8-byte wire header plus tightly
	// packed NV12. It is handed to the frame writer and only regenerated by the
	// next convert, which the writer has already finished with by then.
	payload []byte
}

// newNV12Converter QIs the video interfaces off an existing device. A machine
// or driver without them (some VMs, very old GPUs) gets an error and the caller
// keeps the CPU path.
func newNV12Converter(device, context uintptr) (*nv12Converter, error) {
	video, err := dxQueryInterface(device, &iidID3D11VideoDevice, "ID3D11VideoDevice")
	if err != nil {
		return nil, fmt.Errorf("screencap: GPU colour conversion unavailable: %w", err)
	}
	vc, err := dxQueryInterface(context, &iidID3D11VideoContext, "ID3D11VideoContext")
	if err != nil {
		dxRelease(video)
		return nil, fmt.Errorf("screencap: GPU colour conversion unavailable: %w", err)
	}
	return &nv12Converter{device: device, context: context, video: video, vc: vc}, nil
}

// nv12TargetSize applies the same "shrink to MaxWidth, keep the aspect ratio"
// rule as fit, then rounds down to even numbers because NV12 is 2x2 subsampled.
// It never scales up.
func nv12TargetSize(w, h, maxWidth int) (int, int) {
	tw, th := w, h
	if maxWidth > 0 && tw > maxWidth {
		th = h * maxWidth / w
		tw = maxWidth
	}
	tw &^= 1
	th &^= 1
	if tw < 2 {
		tw = 2
	}
	if th < 2 {
		th = 2
	}
	return tw, th
}

// convert copies src into the converter's input texture, blits it into NV12 at
// the target size and returns the wire payload. The payload is owned by the
// converter and stays valid until the next convert call.
func (c *nv12Converter) convert(src uintptr, srcW, srcH, maxWidth int) ([]byte, error) {
	outW, outH := nv12TargetSize(srcW, srcH, maxWidth)
	if err := c.ensure(srcW, srcH, outW, outH); err != nil {
		return nil, err
	}
	// CopyResource returns void, so its (garbage) RAX is never read; a dead
	// device surfaces as a failing blit or Map below.
	dxCall(c.context, slotContextCopyResource, c.inTex, src)
	return c.blitRead()
}

// convertDIB is convert for a frame that is still in system memory, which is
// the BitBlt path: GDI blitted the window straight into a DIB section, so the
// only copy left is the upload. UpdateSubresource writes the pixels into the
// processor's input texture and replaces the CopyResource convert() needs
// (there is no GPU-side source texture to copy from). The row pitch is 4*width
// because a 32bpp DIB section has no padding.
//
// This is what makes BitBlt affordable: the old path paid ~16ms per 1080p
// frame, ~10.5ms of it in the CPU BGRA->I420 pass plus two 8.3MB copies.
func (c *nv12Converter) convertDIB(bits unsafe.Pointer, srcW, srcH, maxWidth int) ([]byte, error) {
	if bits == nil {
		return nil, errors.New("screencap: DIB pixels are nil")
	}
	outW, outH := nv12TargetSize(srcW, srcH, maxWidth)
	if err := c.ensure(srcW, srcH, outW, outH); err != nil {
		return nil, err
	}
	// ID3D11DeviceContext::UpdateSubresource 的返回值是 void，跟 CopyResource
	// 一样：RAX 里是垃圾，绝不能拿它判断失败（曾经这么写，垃圾高位让
	// failed() 随机命中，1920x1080 这条测试就间歇报 E_INVALIDARG）。真的失败
	// 会在下面的 blit 或 Map 上显形。
	dxCall(c.context, slotContextUpdateSubresource,
		c.inTex,
		0, // 目标子资源
		0, // 整张纹理
		uintptr(bits),
		uintptr(srcW)*4, // 源行间距
		0,               // 2D 纹理忽略深度间距
	)
	return c.blitRead()
}

// blitRead runs the processor on the already-filled input texture and packs the
// NV12 planes into the wire payload. Both input paths (GPU texture and DIB
// upload) end here.
func (c *nv12Converter) blitRead() ([]byte, error) {
	stream := videoProcessorStream{Enable: 1, InputSurface: c.inView}
	if hr := dxCall(c.vc, slotVideoContextBlt, c.processor, c.outView, 0, 1, uintptr(unsafe.Pointer(&stream))); failed(hr) {
		return nil, &dxgiError{op: "ID3D11VideoContext::VideoProcessorBlt", hr: hr}
	}
	dxCall(c.context, slotContextCopyResource, c.staging, c.outTex)

	var mapped d3d11MappedSubresource
	if hr := dxCall(c.context, slotContextMap, c.staging, 0, d3d11MapRead, 0, uintptr(unsafe.Pointer(&mapped))); failed(hr) {
		return nil, &dxgiError{op: "ID3D11DeviceContext::Map", hr: hr}
	}
	defer dxCall(c.context, slotContextUnmap, c.staging, 0)
	if mapped.Data == nil {
		return nil, errors.New("screencap: D3D11 Map returned no data")
	}
	return c.readNV12(&mapped), nil
}

// readNV12 copies the mapped NV12 planes into the wire payload, dropping the
// driver's row padding. The chroma plane starts at RowPitch*Height inside the
// same mapping, with the same pitch.
func (c *nv12Converter) readNV12(mapped *d3d11MappedSubresource) []byte {
	w, h := c.outW, c.outH
	need := frameWireHeaderSize + w*h*3/2
	if len(c.payload) != need {
		c.payload = make([]byte, need)
	}
	writeFrameHeader(c.payload, frameFormatNV12, w, h)

	pitch := int(mapped.RowPitch)
	dst := c.payload[frameWireHeaderSize:]
	src := unsafe.Slice((*byte)(mapped.Data), pitch*h*3/2)
	if pitch == w {
		// Unpadded: luma and chroma are already contiguous.
		copy(dst[:w*h*3/2], src)
		return c.payload
	}
	luma := w * h
	for y := 0; y < h; y++ {
		copy(dst[y*w:(y+1)*w], src[y*pitch:])
	}
	base := pitch * h
	for y := 0; y < h/2; y++ {
		copy(dst[luma+y*w:luma+(y+1)*w], src[base+y*pitch:])
	}
	return c.payload
}

// ensure (re)builds every object for one source/target size pair.
func (c *nv12Converter) ensure(inW, inH, outW, outH int) error {
	if c.processor != 0 && c.inW == inW && c.inH == inH && c.outW == outW && c.outH == outH {
		return nil
	}
	c.releasePipeline()

	desc := videoProcessorContentDesc{
		InputFrameFormat: d3d11VideoFrameFormatProgressive,
		InputFrameRate:   dxgiRational{Numerator: uint32(defaultFPS), Denominator: 1},
		InputWidth:       uint32(inW),
		InputHeight:      uint32(inH),
		OutputFrameRate:  dxgiRational{Numerator: uint32(defaultFPS), Denominator: 1},
		OutputWidth:      uint32(outW),
		OutputHeight:     uint32(outH),
		Usage:            d3d11VideoUsagePlaybackNormal,
	}
	var enum uintptr
	hr := dxCall(c.video, slotVideoDeviceCreateProcessorEnum, uintptr(unsafe.Pointer(&desc)), uintptr(unsafe.Pointer(&enum)))
	if failed(hr) {
		return &dxgiError{op: "ID3D11VideoDevice::CreateVideoProcessorEnumerator", hr: hr}
	}
	if err := checkProcessorFormat(enum, dxgiFormatB8G8R8A8UNorm, d3d11VideoProcessorFormatSupportInput, "BGRA input"); err != nil {
		dxRelease(enum)
		return err
	}
	if err := checkProcessorFormat(enum, dxgiFormatNV12, d3d11VideoProcessorFormatSupportOutput, "NV12 output"); err != nil {
		dxRelease(enum)
		return err
	}

	var proc uintptr
	hr = dxCall(c.video, slotVideoDeviceCreateProcessor, enum, 0, uintptr(unsafe.Pointer(&proc)))
	if failed(hr) {
		dxRelease(enum)
		return &dxgiError{op: "ID3D11VideoDevice::CreateVideoProcessor", hr: hr}
	}
	c.enum, c.processor = enum, proc

	inTex, err := c.createTexture(inW, inH, dxgiFormatB8G8R8A8UNorm, d3d11UsageDefault, d3d11BindRenderTarget, 0)
	if err != nil {
		return err
	}
	c.inTex = inTex

	inDesc := videoProcessorInputViewDesc{ViewDimension: 1} // D3D11_VPIV_DIMENSION_TEXTURE2D
	var inView uintptr
	hr = dxCall(c.video, slotVideoDeviceCreateInputView, inTex, enum, uintptr(unsafe.Pointer(&inDesc)), uintptr(unsafe.Pointer(&inView)))
	if failed(hr) {
		return &dxgiError{op: "ID3D11VideoDevice::CreateVideoProcessorInputView", hr: hr}
	}
	c.inView = inView

	outTex, err := c.createTexture(outW, outH, dxgiFormatNV12, d3d11UsageDefault, d3d11BindRenderTarget, 0)
	if err != nil {
		return err
	}
	c.outTex = outTex

	outDesc := videoProcessorOutputViewDesc{ViewDimension: 1} // D3D11_VPOV_DIMENSION_TEXTURE2D
	var outView uintptr
	hr = dxCall(c.video, slotVideoDeviceCreateOutputView, outTex, enum, uintptr(unsafe.Pointer(&outDesc)), uintptr(unsafe.Pointer(&outView)))
	if failed(hr) {
		return &dxgiError{op: "ID3D11VideoDevice::CreateVideoProcessorOutputView", hr: hr}
	}
	c.outView = outView

	staging, err := c.createTexture(outW, outH, dxgiFormatNV12, d3d11UsageStaging, 0, d3d11CPUAccessRead)
	if err != nil {
		return err
	}
	c.staging = staging

	c.inW, c.inH, c.outW, c.outH = inW, inH, outW, outH

	// Fixed state: progressive input, full-range RGB in, limited-range BT.601
	// out, and the full frame on both sides (device pixels map 1:1 onto the
	// target rectangle the scaler writes).
	inSpace := uintptr(colorSpaceInput)
	outSpace := uintptr(colorSpaceOutput)
	srcRect := rect{Right: int32(inW), Bottom: int32(inH)}
	dstRect := rect{Right: int32(outW), Bottom: int32(outH)}
	dxCall(c.vc, slotVideoContextSetStreamFrameFormat, proc, 0, d3d11VideoFrameFormatProgressive)
	dxCall(c.vc, slotVideoContextSetStreamColorSpace, proc, 0, uintptr(unsafe.Pointer(&inSpace)))
	dxCall(c.vc, slotVideoContextSetOutputColorSpace, proc, uintptr(unsafe.Pointer(&outSpace)))
	dxCall(c.vc, slotVideoContextSetStreamSourceRect, proc, 0, 1, uintptr(unsafe.Pointer(&srcRect)))
	dxCall(c.vc, slotVideoContextSetStreamDestRect, proc, 0, 1, uintptr(unsafe.Pointer(&dstRect)))
	return nil
}

// checkProcessorFormat asks the enumerator whether this driver can use the
// format in the given role.
func checkProcessorFormat(enum uintptr, format uint32, want uint32, what string) error {
	var support uint32
	if hr := dxCall(enum, slotVideoProcessorEnumCheckFormat, uintptr(format), uintptr(unsafe.Pointer(&support))); failed(hr) {
		return &dxgiError{op: "ID3D11VideoProcessorEnumerator::CheckVideoProcessorFormat(" + what + ")", hr: hr}
	}
	if support&want == 0 {
		return fmt.Errorf("screencap: video processor does not support %s (format %d, support 0x%x)", what, format, support)
	}
	return nil
}

// createTexture builds one 2D texture with the given usage/bind/cpu flags.
func (c *nv12Converter) createTexture(w, h int, format, usage, bind, cpu uint32) (uintptr, error) {
	desc := d3d11Texture2DDesc{
		Width:          uint32(w),
		Height:         uint32(h),
		MipLevels:      1,
		ArraySize:      1,
		Format:         format,
		SampleDesc:     d3d11SampleDesc{Count: 1},
		Usage:          usage,
		BindFlags:      bind,
		CPUAccessFlags: cpu,
	}
	var tex uintptr
	if hr := dxCall(c.device, slotDeviceCreateTexture2D, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&tex))); failed(hr) {
		return 0, &dxgiError{op: fmt.Sprintf("ID3D11Device::CreateTexture2D(%dx%d format %d)", w, h, format), hr: hr}
	}
	return tex, nil
}

// releasePipeline drops everything that depends on the current size pair.
func (c *nv12Converter) releasePipeline() {
	dxRelease(c.staging)
	dxRelease(c.outView)
	dxRelease(c.outTex)
	dxRelease(c.inView)
	dxRelease(c.inTex)
	dxRelease(c.processor)
	dxRelease(c.enum)
	c.staging, c.outView, c.outTex, c.inView, c.inTex, c.processor, c.enum = 0, 0, 0, 0, 0, 0, 0
	c.inW, c.inH, c.outW, c.outH = 0, 0, 0, 0
	c.payload = nil
}

// close releases every COM object. The converter is unusable afterwards.
func (c *nv12Converter) close() {
	c.releasePipeline()
	dxRelease(c.vc)
	dxRelease(c.video)
	c.vc, c.video = 0, 0
}

// errGPUFallback means "this capture cannot go through the GPU converter".
// The pipeline answers it by switching to the CPU path for the rest of the
// capture, so a driver that cannot do BGRA->NV12 costs one failed frame, not
// one per tick.
var errGPUFallback = errors.New("screencap: GPU colour conversion unavailable")

// gpuConverter is the lazy, sticky-error wrapper a capturer embeds. The
// converter is created on the first frame that needs it and any failure
// disables the GPU path for good.
type gpuConverter struct {
	conv *nv12Converter
	err  error
}

// convert turns one BGRA texture into an NV12 wire payload. The returned slice
// is owned by the converter and stays valid until the next convert call.
func (g *gpuConverter) convert(device, context, src uintptr, w, h, maxWidth int) ([]byte, error) {
	if g.err != nil {
		return nil, fmt.Errorf("%w: %v", errGPUFallback, g.err)
	}
	if g.conv == nil {
		conv, err := newNV12Converter(device, context)
		if err != nil {
			g.err = err
			return nil, fmt.Errorf("%w: %v", errGPUFallback, err)
		}
		g.conv = conv
	}
	payload, err := g.conv.convert(src, w, h, maxWidth)
	if err != nil {
		// A single failure is not necessarily fatal, but in practice the same
		// machine keeps failing; remembering it keeps every later frame cheap.
		g.err = err
		g.close()
		return nil, fmt.Errorf("%w: %v", errGPUFallback, err)
	}
	return payload, nil
}

// convertDIB is convert for a frame that lives in system memory (BitBlt's DIB
// section). Same contract as convert: the returned slice is owned by the
// converter and stays valid until the next call.
func (g *gpuConverter) convertDIB(device, context uintptr, bits unsafe.Pointer, w, h, maxWidth int) ([]byte, error) {
	if g.err != nil {
		return nil, fmt.Errorf("%w: %v", errGPUFallback, g.err)
	}
	if g.conv == nil {
		conv, err := newNV12Converter(device, context)
		if err != nil {
			g.err = err
			return nil, fmt.Errorf("%w: %v", errGPUFallback, err)
		}
		g.conv = conv
	}
	payload, err := g.conv.convertDIB(bits, w, h, maxWidth)
	if err != nil {
		g.err = err
		g.close()
		return nil, fmt.Errorf("%w: %v", errGPUFallback, err)
	}
	return payload, nil
}

// reset 忘掉之前记录的失败，下一次 convert 会重新建转换器。
// 粘性错误是给「失败就整场不再重试」的旧行为准备的；现在 GPU 通路会退避
// 重试，重试前必须把它清掉，否则每次重试都只会立刻拿到同一个错误。
func (g *gpuConverter) reset() {
	g.close()
	g.err = nil
}

// close releases the converter, if any.
func (g *gpuConverter) close() {
	if g.conv != nil {
		g.conv.close()
		g.conv = nil
	}
}
