import { t } from '@/i18n'
/**
 * 媒体格式识别：mp4/webm/mov/mkv 可原生播放，hls/flv/dash 需 MSE 或第三方库；不支持的容器加载前提示
 */

export type MediaFormat =
  | 'mp4'
  | 'webm'
  | 'mkv'
  | 'avi'
  | 'flv'
  | 'hls'
  | 'wmv'
  | 'mov'
  | 'ts'
  | 'dash'
  | 'unknown'

/** 浏览器原生支持的容器格式（可直接设置 video.src） */
export const BROWSER_NATIVE_FORMATS: MediaFormat[] = [
  'mp4',
  'webm',
  'mov',
  'mkv',
]

/** 通过 MSE / 第三方库可播放的格式 */
export const MSE_SUPPORTED_FORMATS: MediaFormat[] = ['dash', 'flv', 'hls']

/**
 * 从路径或文件名推断格式
 * @param filename 文件路径或文件名
 * @returns 小写格式标识符
 */
export function detectMediaFormat(filename: string): MediaFormat {
  if (!filename) return 'unknown'
  // 先剥离 query/hash，否则签名直链的扩展名会带上 sign=xxx 被误判
  const pathname = filename.split(/[?#]/, 1)[0]
  const lower = pathname.toLowerCase()
  // m3u8 优先匹配
  if (lower.includes('.m3u8')) return 'hls'
  const dotIndex = pathname.lastIndexOf('.')
  if (dotIndex < 0 || dotIndex === pathname.length - 1) return 'unknown'
  const ext = pathname.slice(dotIndex + 1).toLowerCase()
  const formatMap: Record<string, MediaFormat> = {
    mp4: 'mp4',
    m4v: 'mp4',
    webm: 'webm',
    mkv: 'mkv',
    avi: 'avi',
    flv: 'flv',
    wmv: 'wmv',
    mov: 'mov',
    m2ts: 'ts',
    ts: 'ts',
    m3u8: 'hls',
  }
  return formatMap[ext] || 'unknown'
}

/** 是否浏览器原生支持（可直接设置 video.src）；dash/flv/hls 需第三方库 */
export function isBrowserNativeFormat(
  format?: MediaFormat | string | null
): boolean {
  if (!format) return false
  return (BROWSER_NATIVE_FORMATS as string[]).includes(format)
}

/** 是否可播放：unknown 交给浏览器尝试，明确不支持的格式返回 false */
export function isBrowserPlayableFormat(
  format?: MediaFormat | string | null
): boolean {
  if (!format || format === 'unknown') return true
  if (isBrowserNativeFormat(format)) return true
  return (MSE_SUPPORTED_FORMATS as string[]).includes(format)
}

/** 不支持格式提示；avi/wmv 需明确提示换容器，浏览器与转码引擎均无法解析 */
export function getUnsupportedFormatMessage(
  format?: MediaFormat | string | null
): string {
  if (!format || format === 'unknown') {
    return t('该文件格式未知，浏览器无法播放')
  }
  if (format === 'avi' || format === 'wmv') {
    return t(
      '暂不支持 {{format}} 容器（浏览器与浏览器转码引擎都无法解析），请先转换为 MP4 或 MKV',
      { format: format.toUpperCase() }
    )
  }
  return t(
    '该文件格式（{{format}}）不被浏览器原生支持，请选择 MP4/WebM/MOV/MKV 文件',
    {
      format: format.toUpperCase(),
    }
  )
}
