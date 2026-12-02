/**
 * 自定义帧率的取值范围与合法化；上限取 VIDEO_CAPTURE_LIMITS.maxFramerate，
 * 并按分辨率收窄（H.264 宏块率下 2K 144fps、4K 64fps）
 */
// .ts 后缀供 node --experimental-strip-types 按 ESM 直接加载
import {
  FRAME_RATE_OPTIONS,
  RESOLUTION_DIMENSIONS,
  type ResolutionPreset,
} from '../constants.ts'
import {
  MIN_VIDEO_FRAMERATE,
  VIDEO_CAPTURE_LIMITS,
  captureFramerateCeiling,
} from '../core/quality.ts'

export const MIN_CUSTOM_FRAMERATE = MIN_VIDEO_FRAMERATE
export const MAX_CUSTOM_FRAMERATE = VIDEO_CAPTURE_LIMITS.maxFramerate

/** 当前分辨率档位下的最高帧率；native 跟随采集源，按全局上限算 */
export function maxFramerateForResolution(preset: ResolutionPreset): number {
  const size = RESOLUTION_DIMENSIONS[preset]
  if (!size) return MAX_CUSTOM_FRAMERATE
  const ceiling = captureFramerateCeiling(size)
  if (ceiling <= 0) return MAX_CUSTOM_FRAMERATE
  return Math.min(MAX_CUSTOM_FRAMERATE, ceiling)
}

/** 是否为预设档位值 */
export function isPresetFramerate(value: number): boolean {
  return FRAME_RATE_OPTIONS.some((option) => option.value === value)
}

/** 把输入字符串正规化为帧率，越界值夹到边界；空串或非数字返回 null */
export function normalizeFramerateInput(
  raw: string,
  max = MAX_CUSTOM_FRAMERATE
): number | null {
  const text = raw.trim()
  if (text === '') return null
  const value = Number(text)
  if (!Number.isFinite(value)) return null
  return Math.min(max, Math.max(MIN_CUSTOM_FRAMERATE, Math.round(value)))
}
