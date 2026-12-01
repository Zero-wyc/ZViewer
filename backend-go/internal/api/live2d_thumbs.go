package api

import (
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"os"
	"path"
	"path/filepath"
	"strings"

	// 贴图可能是 webp，新版 Cubism 导出支持，解码器要注册进 image.Decode
	_ "golang.org/x/image/webp"
	// png/jpeg/gif 走标准库，显式引入避免依赖同包其它文件的 import
	_ "image/gif"
	_ "image/jpeg"

	"golang.org/x/image/draw"
)

// 模型库缩略图
//
// 选择器里只有「名字 + 大小」等于开盲盒，挑错了要等最长 45 秒加载失败才知道；
// 缩略图取模型自带的第一张贴图缩到 160px，至少能看出配色与画风
//
// 它是贴图图集而非渲染出的立绘，部件是散开的，只当参考用；服务端跑 Cubism 渲染不现实
const (
	// 缩略图文件名，不能以 . 开头：静态下发拒绝点开头的路径段（.meta.json 正靠这条不公开）
	// 双下划线几乎不会与模型自带素材重名，万一重名就跳过，不覆盖原包文件
	live2dThumbFile = "__thumb.png"

	// 缩略图长边，界面最宽只用到 32px，2 倍屏与放大都够
	live2dThumbSize = 160

	// 允许解码的贴图像素上限
	//
	// 8192² 的 RGBA 解码后是 268MB，几个人同时上传就能打穿内存；
	// 超限的模型只是没有缩略图
	live2dThumbMaxPixels = 4096 * 4096

	// 同时解码的张数，解码是纯 CPU 加大内存操作，必须限并发
	live2dThumbParallel = 2

	// 判定存在内容的 alpha 阈值，图集边缘常有半透明噪点，阈值取小了裁不掉
	live2dThumbAlphaCut = 8
)

// live2dThumbSem 限制并发解码，上传与启动回填共用
var live2dThumbSem = make(chan struct{}, live2dThumbParallel)

// live2dThumbPath 返回缩略图的磁盘路径
func (s *Server) live2dThumbPath(modelID string) string {
	return filepath.Join(s.live2dModelDir(modelID), live2dThumbFile)
}

// live2dHasThumb 判断模型有没有可用缩略图
//
// 用 Stat 判断而不是记在 .meta.json：启动回填补出的缩略图不该反过来要求改元数据
func (s *Server) live2dHasThumb(modelID string) bool {
	if !live2dModelIDPattern.MatchString(modelID) {
		return false
	}
	info, err := os.Stat(s.live2dThumbPath(modelID))
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}

// writeLive2DThumb 在模型目录里生成 __thumb.png
//
// 调用方一律忽略返回的 error，缩略图不影响模型可用性；
// 贴图加密、格式非标准或原包已带同名文件都会失败
func writeLive2DThumb(modelDir string) error {
	dst := filepath.Join(modelDir, live2dThumbFile)
	if _, err := os.Stat(dst); err == nil {
		return errLive2DThumbExists
	}

	rel, ok := pickLive2DTexture(filepath.Join(modelDir, live2dEntryFile))
	if !ok {
		return errors.New("模型没有可用的贴图")
	}

	live2dThumbSem <- struct{}{}
	defer func() { <-live2dThumbSem }()

	src, err := decodeLive2DTexture(modelDir, rel)
	if err != nil {
		return err
	}
	thumb := renderLive2DThumb(src)

	// 先写临时文件再改名：静态下发是并发的，直接写会让客户端读到半个 PNG
	tmp, err := os.CreateTemp(modelDir, ".thumb-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if err := png.Encode(tmp, thumb); err != nil {
		tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

var errLive2DThumbExists = errors.New("已有同名文件，跳过")

// pickLive2DTexture 从 model3.json 取第一张贴图的相对路径
//
// 取第一张而非最大的一张：Cubism 导出顺序里 Textures[0] 是脸/身体所在的那张，
// 尺寸最大的往往是背景或特效层
func pickLive2DTexture(entryPath string) (string, bool) {
	raw, err := os.ReadFile(entryPath)
	if err != nil {
		return "", false
	}
	var doc struct {
		FileReferences struct {
			Textures []string `json:"Textures"`
		} `json:"FileReferences"`
	}
	if err := json.Unmarshal(decodeLive2DJSON(raw), &doc); err != nil {
		return "", false
	}
	for _, rel := range doc.FileReferences.Textures {
		if strings.TrimSpace(rel) != "" {
			return rel, true
		}
	}
	return "", false
}

// decodeLive2DTexture 把一张贴图解成 image.Image
//
// 先用 DecodeConfig 只读文件头拿尺寸，超限直接放弃：这一步不分配整张位图，
// 大贴图才不会打穿内存
func decodeLive2DTexture(modelDir, rel string) (image.Image, error) {
	clean := path.Clean("/" + strings.ReplaceAll(rel, "\\", "/"))
	relSlash := strings.TrimPrefix(clean, "/")
	if relSlash == "" || relSlash == "." || strings.HasPrefix(relSlash, "../") {
		return nil, errors.New("贴图路径非法")
	}
	full := filepath.Join(modelDir, filepath.FromSlash(relSlash))
	if !strings.HasPrefix(full, filepath.Clean(modelDir)+string(os.PathSeparator)) {
		return nil, errors.New("贴图路径越界")
	}

	f, err := os.Open(full)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	cfg, format, err := image.DecodeConfig(f)
	if err != nil {
		return nil, err
	}
	switch format {
	case "png", "jpeg", "gif", "webp":
	default:
		return nil, errors.New("不支持的贴图格式：" + format)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, errors.New("贴图尺寸无效")
	}
	if cfg.Width*cfg.Height > live2dThumbMaxPixels {
		return nil, errors.New("贴图过大")
	}
	if _, err := f.Seek(0, 0); err != nil {
		return nil, err
	}
	img, _, err := image.Decode(f)
	return img, err
}

// renderLive2DThumb 裁掉透明边并等比缩到长边 160
//
// 不裁的话，图集里集中在一角的部件在缩略图里只占几个像素
func renderLive2DThumb(src image.Image) *image.NRGBA {
	rect := alphaBounds(src)
	sw, sh := rect.Dx(), rect.Dy()
	if sw <= 0 || sh <= 0 {
		rect = src.Bounds()
		sw, sh = rect.Dx(), rect.Dy()
	}
	dw, dh := live2dThumbSize, live2dThumbSize
	if sw >= sh {
		dh = scaleLive2DThumbSide(sh, sw)
	} else {
		dw = scaleLive2DThumbSide(sw, sh)
	}
	dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	// CatmullRom 在预乘空间插值，透明边缘不会出现黑边
	draw.CatmullRom.Scale(dst, dst.Bounds(), src, rect, draw.Src, nil)
	return dst
}

// scaleLive2DThumbSide 按长边 160 求短边，至少 1 像素
func scaleLive2DThumbSide(side, longest int) int {
	if longest <= 0 {
		return 1
	}
	out := (side*live2dThumbSize + longest/2) / longest
	if out < 1 {
		out = 1
	}
	if out > live2dThumbSize {
		out = live2dThumbSize
	}
	return out
}

// alphaBounds 求非全透明像素的包围盒
//
// 只对 NRGBA/RGBA 精确扫描，PNG 解码出来就是这两种；JPEG 没有 alpha，本来也不需要裁
func alphaBounds(img image.Image) image.Rectangle {
	b := img.Bounds()
	switch src := img.(type) {
	case *image.NRGBA:
		return scanAlphaBounds(b, func(x, y int) uint8 {
			return src.Pix[src.PixOffset(x, y)+3]
		})
	case *image.RGBA:
		return scanAlphaBounds(b, func(x, y int) uint8 {
			return src.Pix[src.PixOffset(x, y)+3]
		})
	}
	return b
}

// scanAlphaBounds 逐像素扫 alpha，4096² 约四千万次取字节、几十毫秒，每个模型只做一次
func scanAlphaBounds(b image.Rectangle, alphaAt func(x, y int) uint8) image.Rectangle {
	minX, minY := b.Max.X, b.Max.Y
	maxX, maxY := b.Min.X-1, b.Min.Y-1
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if alphaAt(x, y) <= live2dThumbAlphaCut {
				continue
			}
			if x < minX {
				minX = x
			}
			if x > maxX {
				maxX = x
			}
			if y < minY {
				minY = y
			}
			if y > maxY {
				maxY = y
			}
		}
	}
	if maxX < minX || maxY < minY {
		// 整张全透明，没有可裁的主体，交给上层退回整幅
		return image.Rectangle{}
	}
	return image.Rect(minX, minY, maxX+1, maxY+1)
}

// warmLive2DThumbs 给本次改动之前入库的模型补缩略图
//
// 必须在后台跑：一张 4096² 贴图解码要几十到几百毫秒，几十个模型会让启动卡住十几秒；
// 串行走（配 live2dThumbSem）是为了不叠内存
func (s *Server) warmLive2DThumbs() {
	for _, meta := range s.readLive2DModels() {
		if s.live2dHasThumb(meta.ID) {
			continue
		}
		if err := writeLive2DThumb(s.live2dModelDir(meta.ID)); err != nil {
			continue
		}
	}
}
