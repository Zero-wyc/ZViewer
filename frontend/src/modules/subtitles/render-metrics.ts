/**
 * 字幕渲染尺寸换算（视口相对字号）
 *
 * ## 为什么不再用固定 px 字号
 *
 * 旧实现把用户设置直接当 CSS `font-size: Npx`，同一个 20px 在 200px 高的
 * 竖屏手机上占画面 10%，在 900px 高的桌面上只占 2.2%——同一份字幕在不同
 * 设备上一大一小，ASS 自带的 PlayResY / 字号比例完全没参与计算。
 *
 * 现在字号以「画面高度的百分比」保存：渲染时按实际画面高度（已扣掉黑边）
 * 换算成 px，各端占画面比例一致。
 *
 * 描边/阴影仍是 px 语义（用户凭观感调的数字），但按 720p 画面高为基准
 * 等比缩放，否则小屏上 2px 描边会比字还粗。
 */

/** 默认字号：占画面高度 6%（接近常见 ASS 字幕的 48/720） */
export const SUBTITLE_FONT_SCALE_DEFAULT = 6
/** 字号下限：占画面高度 2% */
export const SUBTITLE_FONT_SCALE_MIN = 2
/** 字号上限：占画面高度 12% */
export const SUBTITLE_FONT_SCALE_MAX = 12
/**
 * 描边/阴影的基准画面高度（px）。
 * 用户设置的 px 值理解为「画面高 720px 时的观感」，其余高度等比缩放。
 */
export const SUBTITLE_STYLE_REFERENCE_HEIGHT = 720
/** 画面尺寸还没拿到（元数据未就绪）时的兜底字号 */
const FALLBACK_FONT_PX = 20

/** 把字号百分比夹到允许区间（同时兜住旧版本客户端广播来的 px 值） */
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
 * 根据画面高度把「字号百分比 / 描边 / 阴影」换算成实际 px。
 *
 * @param fontScale 字号百分比（画面高度占比）
 * @param pictureHeight 视频画面实际显示高度（px，已扣黑边）
 * @param strokeWidth 描边宽度（720p 基准 px）
 * @param shadowBlur 阴影模糊半径（720p 基准 px）
 */
export function resolveSubtitleRenderMetrics(input: {
  fontScale: number
  pictureHeight: number
  strokeWidth?: number
  shadowBlur?: number
}): SubtitleRenderMetrics {
  const { fontScale, pictureHeight, strokeWidth = 0, shadowBlur = 0 } = input

  // 元数据未就绪：退回旧语义，等 ResizeObserver 触发后自动修正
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
