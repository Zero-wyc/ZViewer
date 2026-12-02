import { i18next, t } from '@/i18n'
/** 计数缩写格式化；时长格式化见 lib/utils.ts */

export interface FormatCountShortOptions {
  /** 无效输入时返回的占位文案 */
  placeholder?: string
  /** 0 和负数也返回占位文案 */
  nonPositiveAsPlaceholder?: boolean
  /** 中文缩写风格：cn 用万/亿，letter 用 w */
  style?: 'cn' | 'letter'
}

const trimZero = (value: number) => value.toFixed(1).replace(/\.0$/, '')

/** 短计数格式化：中文用万/亿/w，英文界面用 K/M */
export function formatCountShort(
  n: number | null | undefined,
  opts: FormatCountShortOptions = {}
): string {
  const {
    placeholder = '',
    nonPositiveAsPlaceholder = false,
    style = 'cn',
  } = opts
  if (n == null || !Number.isFinite(n)) return placeholder
  if (nonPositiveAsPlaceholder && n <= 0) return placeholder
  // 非中文界面用 K/M，与中文量级词分开处理
  if (i18next.language !== 'zh-CN') {
    if (n >= 1e6) return `${trimZero(n / 1e6)}M`
    if (n >= 1e3) return `${trimZero(n / 1e3)}K`
    return String(n)
  }
  if (style === 'letter') {
    if (n >= 10_000) {
      return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}w`
    }
    return String(n)
  }
  if (n >= 1e8) return t('{{value}}亿', { value: (n / 1e8).toFixed(1) })
  if (n >= 1e4) return t('{{value}}万', { value: (n / 1e4).toFixed(1) })
  return String(n)
}
