//go:build windows && amd64

package screencap

import (
	"encoding/binary"
	"runtime"
	"testing"
	"unsafe"
)

// 这两个常量只为测试服务：用 STAGING 纹理当转换的输入，才能从 CPU 填像素。
const (
	testD3D11CPUAccessWrite = 0x10000
	testD3D11MapWrite       = 2
)

// TestNV12SolidColours 验证 GPU 色彩转换真的把 BGRA 变成了正确的 NV12：
// 纯黑/纯白/红绿蓝各转一帧，检查亮度和色度落在 BT.601 视频范围的预期位置。
// 这条测试覆盖的是「驱动能不能用视频处理器」和「平面布局对不对」，缺一不可。
func TestNV12SolidColours(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	device, context, err := dxgiCreateDevice(0)
	if err != nil {
		t.Skipf("没有可用的 D3D11 设备: %v", err)
	}
	defer dxRelease(context)
	defer dxRelease(device)

	conv, err := newNV12Converter(device, context)
	if err != nil {
		t.Skipf("这台机器不能做 GPU 色彩转换: %v", err)
	}
	defer conv.close()

	const w, h = 64, 32
	cases := []struct {
		name    string
		r, g, b byte
		yMin    int
		yMax    int
		uMin    int
		uMax    int
		vMin    int
		vMax    int
	}{
		{"black", 0, 0, 0, 12, 22, 122, 134, 122, 134},
		{"white", 255, 255, 255, 228, 240, 122, 134, 122, 134},
		{"red", 255, 0, 0, 70, 95, 80, 100, 225, 255},
		{"green", 0, 255, 0, 130, 160, 45, 62, 25, 45},
		{"blue", 0, 0, 255, 20, 45, 225, 255, 100, 120},
	}
	for _, tc := range cases {
		src, err := conv.createTexture(w, h, dxgiFormatB8G8R8A8UNorm, d3d11UsageStaging, 0, testD3D11CPUAccessWrite)
		if err != nil {
			t.Fatalf("%s: 建输入纹理失败: %v", tc.name, err)
		}
		var mapped d3d11MappedSubresource
		if hr := dxCall(context, slotContextMap, src, 0, testD3D11MapWrite, 0, uintptr(unsafe.Pointer(&mapped))); failed(hr) {
			t.Fatalf("%s: Map 输入纹理失败: %s", tc.name, hresultName(hr))
		}
		pitch := int(mapped.RowPitch)
		row := unsafe.Slice((*byte)(mapped.Data), pitch*h)
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				p := row[y*pitch+x*4:]
				p[0], p[1], p[2], p[3] = tc.b, tc.g, tc.r, 255
			}
		}
		dxCall(context, slotContextUnmap, src, 0)

		payload, err := conv.convert(src, w, h, 0)
		dxRelease(src)
		if err != nil {
			t.Fatalf("%s: 转换失败: %v", tc.name, err)
		}
		if len(payload) != frameWireHeaderSize+w*h*3/2 {
			t.Fatalf("%s: 负载长度 %d, 期望 %d", tc.name, len(payload), frameWireHeaderSize+w*h*3/2)
		}
		if payload[1] != frameFormatNV12 {
			t.Fatalf("%s: 格式字节 %d, 期望 %d", tc.name, payload[1], frameFormatNV12)
		}
		if gw, gh := binary.LittleEndian.Uint16(payload[2:4]), binary.LittleEndian.Uint16(payload[4:6]); int(gw) != w || int(gh) != h {
			t.Fatalf("%s: 帧头尺寸 %dx%d, 期望 %dx%d", tc.name, gw, gh, w, h)
		}

		yPlane := payload[frameWireHeaderSize:]
		// UV 是交错平面：偶数字节是 U，奇数字节是 V。
		uvPlane := yPlane[w*h:]
		px := h/2*w + w/2
		uv := h/4*w + (w/2)&^1
		y, u, v := int(yPlane[px]), int(uvPlane[uv]), int(uvPlane[uv+1])
		if y < tc.yMin || y > tc.yMax || u < tc.uMin || u > tc.uMax || v < tc.vMin || v > tc.vMax {
			t.Errorf("%s: NV12 = Y%d U%d V%d, 期望 Y[%d,%d] U[%d,%d] V[%d,%d]",
				tc.name, y, u, v, tc.yMin, tc.yMax, tc.uMin, tc.uMax, tc.vMin, tc.vMax)
		}
	}
}

// TestNV12ScalesToMaxWidth 验证超宽帧被缩到 maxWidth（而不是被裁掉或变形）。
func TestNV12ScalesToMaxWidth(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	device, context, err := dxgiCreateDevice(0)
	if err != nil {
		t.Skipf("没有可用的 D3D11 设备: %v", err)
	}
	defer dxRelease(context)
	defer dxRelease(device)

	conv, err := newNV12Converter(device, context)
	if err != nil {
		t.Skipf("这台机器不能做 GPU 色彩转换: %v", err)
	}
	defer conv.close()

	const w, h = 1920, 1080
	src, err := conv.createTexture(w, h, dxgiFormatB8G8R8A8UNorm, d3d11UsageStaging, 0, testD3D11CPUAccessWrite)
	if err != nil {
		t.Fatalf("建输入纹理失败: %v", err)
	}
	defer dxRelease(src)

	payload, err := conv.convert(src, w, h, 1280)
	if err != nil {
		t.Fatalf("转换失败: %v", err)
	}
	gw := int(binary.LittleEndian.Uint16(payload[2:4]))
	gh := int(binary.LittleEndian.Uint16(payload[4:6]))
	if gw != 1280 || gh != 720 {
		t.Fatalf("缩放结果 %dx%d, 期望 1280x720", gw, gh)
	}
	if len(payload) != frameWireHeaderSize+gw*gh*3/2 {
		t.Fatalf("负载长度 %d 与 %dx%d 不匹配", len(payload), gw, gh)
	}
}

// bgraPixels 造一块 w×h 的 32bpp BGRA 系统内存，图案随 (x,y) 变化，用来和
// 纹理输入逐字节对比。
func bgraPixels(w, h int) []byte {
	pix := make([]byte, w*h*4)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			p := pix[(y*w+x)*4:]
			p[0] = byte(x * 255 / w)    // B
			p[1] = byte(y * 255 / h)    // G
			p[2] = byte((x + y) & 0xFF) // R
			p[3] = 0xFF
		}
	}
	return pix
}

// TestNV12DIBUploadMatchesTexture 验证 UpdateSubresource 上传（BitBlt 通路的
// 输入方式）和 CopyResource（桌面复制/WGC 的输入方式）转出来的 NV12 完全一致：
// 行间距、通道顺序、平面布局任何一处写错，这条测试都会红。
func TestNV12DIBUploadMatchesTexture(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	device, context, err := dxgiCreateDevice(0)
	if err != nil {
		t.Skipf("没有可用的 D3D11 设备: %v", err)
	}
	defer dxRelease(context)
	defer dxRelease(device)

	conv, err := newNV12Converter(device, context)
	if err != nil {
		t.Skipf("这台机器不能做 GPU 色彩转换: %v", err)
	}
	defer conv.close()

	const w, h = 320, 180
	pix := bgraPixels(w, h)

	// 纹理输入：把同一份像素写进一张 STAGING 纹理，走 convert（CopyResource）。
	tex, err := conv.createTexture(w, h, dxgiFormatB8G8R8A8UNorm, d3d11UsageStaging, 0, testD3D11CPUAccessWrite)
	if err != nil {
		t.Fatalf("建输入纹理失败: %v", err)
	}
	defer dxRelease(tex)
	var mapped d3d11MappedSubresource
	if hr := dxCall(context, slotContextMap, tex, 0, testD3D11MapWrite, 0, uintptr(unsafe.Pointer(&mapped))); failed(hr) {
		t.Fatalf("Map 输入纹理失败: %s", hresultName(hr))
	}
	pitch := int(mapped.RowPitch)
	rows := unsafe.Slice((*byte)(mapped.Data), pitch*h)
	for y := 0; y < h; y++ {
		copy(rows[y*pitch:], pix[y*w*4:(y+1)*w*4])
	}
	dxCall(context, slotContextUnmap, tex, 0)

	fromTexture, err := conv.convert(tex, w, h, 0)
	if err != nil {
		t.Fatalf("纹理输入转换失败: %v", err)
	}
	want := make([]byte, len(fromTexture))
	copy(want, fromTexture)

	fromDIB, err := conv.convertDIB(unsafe.Pointer(&pix[0]), w, h, 0)
	if err != nil {
		t.Fatalf("DIB 上传转换失败: %v", err)
	}
	if len(fromDIB) != len(want) {
		t.Fatalf("负载长度 DIB %d, 纹理 %d", len(fromDIB), len(want))
	}
	for i := range want {
		if fromDIB[i] != want[i] {
			t.Fatalf("第 %d 字节不同: DIB %d, 纹理 %d", i, fromDIB[i], want[i])
		}
	}
}

// TestNV12DIBUploadScales 验证从系统内存上传的帧一样会被缩到 maxWidth。
func TestNV12DIBUploadScales(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	device, context, err := dxgiCreateDevice(0)
	if err != nil {
		t.Skipf("没有可用的 D3D11 设备: %v", err)
	}
	defer dxRelease(context)
	defer dxRelease(device)

	conv, err := newNV12Converter(device, context)
	if err != nil {
		t.Skipf("这台机器不能做 GPU 色彩转换: %v", err)
	}
	defer conv.close()

	const w, h = 1920, 1080
	pix := bgraPixels(w, h)
	payload, err := conv.convertDIB(unsafe.Pointer(&pix[0]), w, h, 1280)
	if err != nil {
		t.Fatalf("转换失败: %v", err)
	}
	gw := int(binary.LittleEndian.Uint16(payload[2:4]))
	gh := int(binary.LittleEndian.Uint16(payload[4:6]))
	if gw != 1280 || gh != 720 {
		t.Fatalf("缩放结果 %dx%d, 期望 1280x720", gw, gh)
	}
	if len(payload) != frameWireHeaderSize+gw*gh*3/2 {
		t.Fatalf("负载长度 %d 与 %dx%d 不匹配", len(payload), gw, gh)
	}
}
