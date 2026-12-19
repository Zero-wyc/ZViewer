//go:build windows && amd64

package screencap

import (
	"fmt"
	"image"
	"unsafe"
)

// dibSurface 是一块 GDI 可以直接往里画的 32bpp 顶行序 DIB 区，加上选中它的
// 内存 DC。它的存在只有一个原因：让 BitBlt 之后的那条链不再经过 CPU。
//
// 老的窗口路径每帧是三件事：BitBlt 进兼容位图 -> GetDIBits 把 8.3MB 拷出来
// -> swapBGRA 换通道（1080p 合计约 5.8ms）。DIB 区把这三步并为一步：GDI 写
// 的就是我们拿得到指针的普通内存，而且里面已经是 GPU 想要的 BGRA 原样，
// 连换通道都省了——只有走 CPU 通路（GPU 转换不可用）时才需要 swapBGRA。
//
// DIB 区按窗口大小复用：窗口尺寸不变时整场采集只创建一次，逐帧开销只有一次
// BitBlt；尺寸变了就整块换掉（ensure 里处理）。
type dibSurface struct {
	dc   uintptr        // 内存 DC（这条通路的 GDI 目标）
	bmp  uintptr        // 选中在 dc 里的 DIB 位图
	prev uintptr        // dc 原来的位图，释放前要换回去
	bits unsafe.Pointer // DIB 像素起点，GDI 直接写这里
	w, h int
}

// ensure 保证 DIB 区正好是 w×h，尺寸变了就重建位图。DC 一直复用。
func (d *dibSurface) ensure(w, h int) error {
	if w <= 0 || h <= 0 {
		return fmt.Errorf("screencap: DIB section with empty size %dx%d", w, h)
	}
	if d.dc == 0 {
		screenDC, _, _ := procGetDC.Call(0)
		if screenDC == 0 {
			return fmt.Errorf("screencap: GetDC(NULL) failed")
		}
		dc, _, err := procCreateCompatibleDC.Call(screenDC)
		procReleaseDC.Call(0, screenDC)
		if dc == 0 {
			return callError("CreateCompatibleDC", err)
		}
		d.dc = dc
	}
	if d.bmp != 0 && d.w == w && d.h == h {
		return nil
	}
	d.deleteBitmap()

	// Height 取负 = 顶行序：第 0 行就是画面最上面那一行，和 image.RGBA 的
	// 行序一致，后面不管是包成 *image.RGBA 还是上传给 GPU 都不用翻行。
	info := bitmapInfo{Header: bitmapInfoHeader{
		Size:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		Width:       int32(w),
		Height:      -int32(h),
		Planes:      1,
		BitCount:    32,
		Compression: biRGB,
		SizeImage:   uint32(w) * uint32(h) * 4,
	}}
	var bits unsafe.Pointer
	bmp, _, err := procCreateDIBSection.Call(
		d.dc,
		uintptr(unsafe.Pointer(&info)),
		0, // DIB_RGB_COLORS
		uintptr(unsafe.Pointer(&bits)),
		0, // 不要文件映射：纯粹的匿名像素内存
		0,
	)
	if bmp == 0 || bits == nil {
		return callError("CreateDIBSection", err)
	}
	old, _, err := procSelectObject.Call(d.dc, bmp)
	if old == 0 || old == ^uintptr(0) {
		procDeleteObject.Call(bmp)
		return callError("SelectObject", err)
	}
	d.bmp, d.prev, d.bits, d.w, d.h = bmp, old, bits, w, h
	return nil
}

// image 把 DIB 的像素包成 *image.RGBA，不做任何拷贝。返回的像素就是 DIB 自己
// 的内存：下一次 BitBlt 会整帧覆盖它，所以调用方要么在这一帧内用完，要么自己
// 拷走（rememberLast/fit 都是这样）。
func (d *dibSurface) image() *image.RGBA {
	if d.bits == nil || d.w <= 0 || d.h <= 0 {
		return nil
	}
	return &image.RGBA{
		Pix:    unsafe.Slice((*byte)(d.bits), d.w*d.h*4),
		Stride: d.w * 4,
		Rect:   image.Rect(0, 0, d.w, d.h),
	}
}

// deleteBitmap 只丢掉位图，保留 DC 供下一次 ensure 复用。
func (d *dibSurface) deleteBitmap() {
	if d.bmp == 0 {
		return
	}
	if d.prev != 0 {
		procSelectObject.Call(d.dc, d.prev)
	}
	procDeleteObject.Call(d.bmp)
	d.bmp, d.prev, d.bits, d.w, d.h = 0, 0, nil, 0, 0
}

// release 把位图和 DC 一起还给 GDI。必须在创建它们的线程上调用。
func (d *dibSurface) release() {
	d.deleteBitmap()
	if d.dc != 0 {
		procDeleteDC.Call(d.dc)
		d.dc = 0
	}
}
