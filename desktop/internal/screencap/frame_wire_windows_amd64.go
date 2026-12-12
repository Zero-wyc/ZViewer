//go:build windows && amd64

package screencap

import (
	"encoding/binary"
	"image"
)

// 壳 → 页面的帧格式。原来一帧就是裸 JPEG 字节，现在前面加一个 8 字节小端帧头，
// 让页面能区分两种负载：
//
//	0  version（= frameWireVersion）
//	1  format（frameFormatJPEG / frameFormatI420 / frameFormatNV12）
//	2  width  uint16
//	4  height uint16
//	6  保留（0）
//
// 为什么要加 I420：JPEG 编解码是这条本机回环链路上最贵的一段。Go 的
// image/jpeg 编一帧 1080p 要 60ms 左右 CPU（60fps 约 3.8 核），页面侧再把 JPEG
// 解回像素又要两核，而这段链路根本不经过网络——两个进程在同一台机器上。
// 直接送未压缩的 I420（1920x1080 一帧 3.1MB，60fps 约 186MB/s，回环足够）之后，
// 两侧的编解码全部消失：壳只做一次整数色度变换，页面把缓冲直接包成 VideoFrame。
const (
	frameWireHeaderSize = 8
	frameWireVersion    = 1

	frameFormatJPEG = 1
	frameFormatI420 = 2
	// frameFormatNV12 是 GPU 转换出来的负载：Y 平面 w*h，紧跟 UV 交织平面
	// w*h/2（两者都按 w 紧凑排列，没有行填充）。比 I420 少一次平面拼接，
	// 也是 D3D11 视频处理器唯一能直接吐出的格式。
	frameFormatNV12 = 3
)

// encodeFrame 把一帧像素打包成带帧头的负载；opts.Raw 时走 I420，否则走 JPEG。
func encodeFrame(img *image.RGBA, opts Options) ([]byte, error) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, nil
	}
	if opts.Raw {
		return encodeI420Frame(img), nil
	}
	data, err := encodeJPEG(img, opts.Quality)
	if err != nil {
		return nil, err
	}
	return framePayload(frameFormatJPEG, w, h, data), nil
}

// framePayload 在负载前面拼一个帧头。
func framePayload(format byte, width, height int, data []byte) []byte {
	out := make([]byte, frameWireHeaderSize+len(data))
	writeFrameHeader(out, format, width, height)
	copy(out[frameWireHeaderSize:], data)
	return out
}

func writeFrameHeader(dst []byte, format byte, width, height int) {
	dst[0] = frameWireVersion
	dst[1] = format
	binary.LittleEndian.PutUint16(dst[2:4], uint16(width))
	binary.LittleEndian.PutUint16(dst[4:6], uint16(height))
	dst[6], dst[7] = 0, 0
}

// nv12Dark 判断一份 NV12 负载的亮度平面是不是全黑，作用与 isBlack 相同：
// 用来识别「WGC 正在返回黑帧」这种看起来成功、其实没画面的情况。
func nv12Dark(payload []byte) bool {
	if len(payload) < frameWireHeaderSize || payload[1] != frameFormatNV12 {
		return false
	}
	width := int(binary.LittleEndian.Uint16(payload[2:4]))
	height := int(binary.LittleEndian.Uint16(payload[4:6]))
	if width <= 0 || height <= 0 {
		return false
	}
	y := payload[frameWireHeaderSize:]
	total := width * height
	if len(y) < total {
		return false
	}
	step := 1
	if total > 8192 {
		step = total / 8192
	}
	for i := 0; i < total; i += step {
		// 16 是 BT.601 视频范围的黑电平；全黑窗口的 Y 平面就是这个值。
		if y[i] > 16 {
			return false
		}
	}
	return true
}

// encodeI420Frame 把 RGBA 像素转成 I420（BT.601 视频范围）。宽高取偶数：
// 4:2:0 的两个色度平面是半分辨率，奇数边长会让页面侧的 VideoFrame 布局对不上。
// 结果自带帧头，可以直接交给 emit。
func encodeI420Frame(img *image.RGBA) []byte {
	b := img.Bounds()
	width := b.Dx() &^ 1
	height := b.Dy() &^ 1
	if width <= 0 || height <= 0 {
		return nil
	}
	ySize := width * height
	chromaSize := ySize / 4
	out := make([]byte, frameWireHeaderSize+ySize+2*chromaSize)
	writeFrameHeader(out, frameFormatI420, width, height)

	yPlane := out[frameWireHeaderSize : frameWireHeaderSize+ySize]
	uPlane := out[frameWireHeaderSize+ySize : frameWireHeaderSize+ySize+chromaSize]
	vPlane := out[frameWireHeaderSize+ySize+chromaSize:]

	stride := img.Stride
	base := img.PixOffset(b.Min.X, b.Min.Y)

	for y := 0; y < height; y += 2 {
		row0 := base + y*stride
		row1 := row0 + stride
		yOut := y * width
		yOutNext := yOut + width
		chromaOut := (y / 2) * (width / 2)
		for x := 0; x < width; x += 2 {
			p00 := img.Pix[row0+x*4:]
			p01 := img.Pix[row0+x*4+4:]
			p10 := img.Pix[row1+x*4:]
			p11 := img.Pix[row1+x*4+4:]

			r0, g0, b0 := int32(p00[0]), int32(p00[1]), int32(p00[2])
			r1, g1, b1 := int32(p01[0]), int32(p01[1]), int32(p01[2])
			r2, g2, b2 := int32(p10[0]), int32(p10[1]), int32(p10[2])
			r3, g3, b3 := int32(p11[0]), int32(p11[1]), int32(p11[2])

			yPlane[yOut+x] = luma(r0, g0, b0)
			yPlane[yOut+x+1] = luma(r1, g1, b1)
			yPlane[yOutNext+x] = luma(r2, g2, b2)
			yPlane[yOutNext+x+1] = luma(r3, g3, b3)

			// 色度用 2x2 的平均值：先平均再换算，比先换算再平均少算三倍。
			ra := (r0 + r1 + r2 + r3 + 2) >> 2
			ga := (g0 + g1 + g2 + g3 + 2) >> 2
			ba := (b0 + b1 + b2 + b3 + 2) >> 2
			uPlane[chromaOut+x/2] = chroma(((-38*ra - 74*ga + 112*ba + 128) >> 8) + 128)
			vPlane[chromaOut+x/2] = chroma(((112*ra - 94*ga - 18*ba + 128) >> 8) + 128)
		}
	}
	return out
}

// luma 是 BT.601 的整数亮度（16..235 视频范围），输入 0..255 时结果天然在范围内。
func luma(r, g, b int32) byte {
	return byte((66*r+129*g+25*b+128)>>8 + 16)
}

// chroma 把 BT.601 的色度固定在 0..255：浮点公式的极值会略微越界。
func chroma(v int32) byte {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return byte(v)
}
