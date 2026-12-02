import { t } from '@/i18n'
/**
 * 视频解码 / HDR 能力探测：起播前避免 HEVC Main10 在不支持的设备上黑屏。
 * isTypeSupported=false 是硬结论；true 不代表系统 HDR 已开启，此处不拦截。
 * 探测的是后端托管页面所在浏览器的能力
 */

export type HdrSupportLevel = 'full' | 'decode' | 'none'

/** HEVC Main10 代表性编码串（B站 HDR 轨为 hvc1.2.4.H150.90，同属 Main10） */
const HEVC_MAIN10_PROBES = [
  'hvc1.2.4.L150.B0',
  'hev1.2.4.L150.B0',
  'hvc1.2.4.H150.90',
]

/** 音频编码前缀（决定 MSE mime 用 audio/mp4 还是 video/mp4） */
const AUDIO_CODEC_RE = /^(mp4a|ac-3|ec-3|opus|flac|dts|alac)/i

let cachedLevel: HdrSupportLevel | null = null
let cachedHevc: boolean | null = null

function hasMse(): boolean {
  return (
    typeof MediaSource !== 'undefined' &&
    typeof MediaSource.isTypeSupported === 'function'
  )
}

function mseSupports(codecs: string, mime: 'video/mp4' | 'audio/mp4'): boolean {
  if (!hasMse()) return false
  try {
    return MediaSource.isTypeSupported(`${mime}; codecs="${codecs}"`)
  } catch {
    return false
  }
}

/** 编码串能否被 MSE 解码：空值放行，组合串逐个校验，全音频用 audio/mp4 */
export function canDecodeCodecs(codecs?: string | null): boolean {
  if (!codecs) return true
  if (!hasMse()) return false
  const parts = codecs
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return true
  const mime = parts.every((p) => AUDIO_CODEC_RE.test(p))
    ? 'audio/mp4'
    : 'video/mp4'
  return parts.every((p) => mseSupports(p, mime))
}

/** 当前环境是否具备 HEVC（Main10）解码能力 */
export function isHevcDecodable(): boolean {
  if (cachedHevc !== null) return cachedHevc
  cachedHevc = HEVC_MAIN10_PROBES.some((c) => mseSupports(c, 'video/mp4'))
  return cachedHevc
}

/** 当前显示环境是否声明支持 HDR（Chrome 系为 dynamic-range 媒体查询） */
export function isHdrDisplay(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false
  }
  try {
    if (window.matchMedia('(dynamic-range: high)').matches) return true
  } catch {
    /* ignore */
  }
  try {
    return window.matchMedia('(video-dynamic-range: high)').matches
  } catch {
    return false
  }
}

/** HDR 支持等级：none 不可解码，decode 可解码但显示未声明 HDR，full 两者兼备 */
export function getHdrSupport(): HdrSupportLevel {
  if (cachedLevel) return cachedLevel
  if (!isHevcDecodable()) {
    cachedLevel = 'none'
    return cachedLevel
  }
  cachedLevel = isHdrDisplay() ? 'full' : 'decode'
  return cachedLevel
}

/** 是否属于 HDR 清晰度档位（B站：125=HDR 真彩，126=杜比视界） */
export function isHdrQn(qn?: number): boolean {
  return qn === 125 || qn === 126
}

export type HdrUnsupportedReason = 'browser' | 'device'

/** Firefox 的 MSE 没有 HEVC 解码，是唯一常见的内核级不支持 */
function isFirefox(): boolean {
  if (typeof navigator === 'undefined') return false
  return /firefox\/|fxios\//i.test(navigator.userAgent)
}

/** HDR 不可用原因：browser（Firefox 内核不支持）、device（缺 10bit 硬解）、null（可用） */
export function getHdrUnsupportedReason(): HdrUnsupportedReason | null {
  if (getHdrSupport() !== 'none') return null
  return isFirefox() ? 'browser' : 'device'
}

/** 清晰度选项后缀（不含括号）；可用时返回空串 */
export function hdrUnsupportedLabel(): string {
  const reason = getHdrUnsupportedReason()
  if (!reason) return ''
  return reason === 'browser' ? t('需换用 Edge/Chrome') : t('本机不支持')
}

/** 选中不可用 HDR 档位时的提示文案 */
export function hdrUnsupportedMessage(): string {
  return getHdrUnsupportedReason() === 'browser'
    ? t('当前浏览器无法解码 HDR，请用 Edge 或 Chrome 打开')
    : t('本机无法解码 HDR，已保持当前清晰度')
}

/** 测试/热更新用：清空探测缓存 */
export function resetHdrCapabilityCache(): void {
  cachedLevel = null
  cachedHevc = null
}
