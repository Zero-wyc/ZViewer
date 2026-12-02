/**
 * 字幕渲染尺寸换算，字号以画面高度百分比表示
 *
 * 按实际画面高度（已扣黑边）换算成 px，各端占画面比例一致；描边与阴影仍是
 * px 语义，按 720p 画面高为基准等比缩放
 */

/** 默认字号：占画面高度 6%（接近常见 ASS 字幕的 48/720） */
export const SUBTITLE_FONT_SCALE_DEFAULT = 6
/** 字号下限：占画面高度 2% */
export const SUBTITLE_FONT_SCALE_MIN = 2
/** 字号上限：占画面高度 12% */
export const SUBTITLE_FONT_SCALE_MAX = 12
/**
 * 描边与阴影的基准画面高度，px
 *
 * 用户设置的 px 值是「画面高 720px 时」的观感，其余高度等比缩放
 */
export const SUBTITLE_STYLE_REFERENCE_HEIGHT = 720
/** 元数据未就绪时的临时字号 */
const FALLBACK_FONT_PX = 20

/** 字号百分比夹到允许区间，旧客户端广播的 px 值也会被夹住 */
export function clampFontScale(scale: number): number {
  if (!Number.isFinite(scale)) return SUBTITLE_FONT_SCALE_DEFAULT
  return Math.min(
    SUBTITLE_FONT_SCALE_MAX,
    Math.max(SUBTITLE_FONT_SCALE_MIN, scale)
  )
}

export interface SubtitleRenderMetrics {
  /** 实际字号（px） */
  fontSizePx: number
  /** 实际描边宽度（px），0 表示无描边 */
  strokeWidthPx: number
  /** 实际阴影模糊半径（px），0 表示无阴影 */
  shadowBlurPx: number
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/**
 * 按画面高度把字号百分比、描边、阴影换算成 px
 *
 * @param fontScale 字号占画面高度百分比
 * @param pictureHeight 画面实际显示高度，px，已扣黑边
 * @param strokeWidth 描边宽度，720p 基准 px
 * @param shadowBlur 阴影模糊半径，720p 基准 px
 */
export function resolveSubtitleRenderMetrics(input: {
  fontScale: number
  pictureHeight: number
  strokeWidth?: number
  shadowBlur?: number
}): SubtitleRenderMetrics {
  const { fontScale, pictureHeight, strokeWidth = 0, shadowBlur = 0 } = input

  // 元数据未就绪，等 ResizeObserver 触发后修正
  if (!(pictureHeight > 0)) {
    return {
      fontSizePx: FALLBACK_FONT_PX,
      strokeWidthPx: strokeWidth,
      shadowBlurPx: shadowBlur,
    }
  }

  const styleFactor = pictureHeight / SUBTITLE_STYLE_REFERENCE_HEIGHT
  return {
    fontSizePx: round1((pictureHeight * clampFontScale(fontScale)) / 100),
    strokeWidthPx: strokeWidth > 0 ? round1(strokeWidth * styleFactor) : 0,
    shadowBlurPx: shadowBlur > 0 ? round1(shadowBlur * styleFactor) : 0,
  }
}
