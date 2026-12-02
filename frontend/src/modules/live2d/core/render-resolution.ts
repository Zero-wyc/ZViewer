// 画布超采样倍率：Live2D 是贴图网格变形，模型放大到 42% 视口高后边缘质量取决于采样密度
// 按总像素预算给倍率，小窗口多采、大窗口少采，显存与填充率开销基本恒定
// 不跟 devicePixelRatio 走：dpr=1 屏上 1x 渲染会把 4096 贴图压成柔光
// 上限 2x 控制大视口填充率，下限 1x 不比点对点更糊

/** 像素预算约 400 万（1440×900 → 1.8x，1080p → 1.4x） */
export const LIVE2D_RENDER_PIXEL_BUDGET = 4_200_000
/** 倍率上限 */
export const LIVE2D_RENDER_MAX_RESOLUTION = 2

export function resolutionForViewport(
  width: number,
  height: number,
  budget = LIVE2D_RENDER_PIXEL_BUDGET
): number {
  // 尺寸取不到（0 / NaN）时按 720p 算，避免算出 Infinity 撑爆 canvas
  const w = Number.isFinite(width) && width > 0 ? width : 1280
  const h = Number.isFinite(height) && height > 0 ? height : 720
  const ratio = Math.sqrt(budget / Math.max(1, w * h))
  return Math.min(LIVE2D_RENDER_MAX_RESOLUTION, Math.max(1, ratio))
}

/**
 * 倍率跨过该档位才真正重设
 *
 * 改倍率会重建 framebuffer，拖动窗口时每像素改一次等于每秒重建几十次
 */
export const LIVE2D_RESOLUTION_STEP = 0.25

export function shouldUpdateResolution(current: number, next: number): boolean {
  if (!Number.isFinite(current) || !Number.isFinite(next)) return false
  return Math.abs(current - next) >= LIVE2D_RESOLUTION_STEP
}
