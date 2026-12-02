import {
  argbFromHex,
  hexFromArgb,
  themeFromSourceColor,
} from '@material/material-color-utilities'
import { DEFAULT_SEED } from './themes'

/** 校验 hex 颜色（3/6/8 位，可带 #） */
function isValidHexColor(color: string): boolean {
  if (typeof color !== 'string') return false
  return /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color.trim())
}

/** ARGB 拆成 RGB 分量，用于 rgb(...) 字符串 */
function rgbComponents(argb: number): { r: number; g: number; b: number } {
  const hex = hexFromArgb(argb).replace('#', '')
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  }
}

/**
 * 用 Material You（Monet）从种子色生成 MD3 CSS 变量
 * @param sourceColor 十六进制种子色
 * @param isDark 是否深色模式
 * @returns CSS 变量名到色值的映射
 */
export function generateMonetTheme(
  sourceColor: string,
  isDark: boolean
): Record<string, string> {
  // 先校验 hex，避免 Material 库抛出难定位的错误
  if (!isValidHexColor(sourceColor)) {
    throw new Error(`invalid source color: ${String(sourceColor)}`)
  }

  const sourceArgb = argbFromHex(sourceColor)
  const theme = themeFromSourceColor(sourceArgb)

  // 库可能返回不完整对象
  if (
    !theme ||
    !theme.schemes ||
    !theme.schemes.light ||
    !theme.schemes.dark ||
    !theme.palettes ||
    !theme.palettes.neutral ||
    !theme.palettes.primary ||
    !theme.palettes.secondary ||
    !theme.palettes.tertiary
  ) {
    throw new Error('themeFromSourceColor returned an incomplete theme')
  }

  const scheme = isDark ? theme.schemes.dark : theme.schemes.light
  if (!scheme) {
    throw new Error('selected scheme is undefined')
  }

  const vars: Record<string, string> = {}

  const colorRoles: Array<[keyof typeof scheme, string]> = [
    ['primary', '--md-sys-color-primary'],
    ['onPrimary', '--md-sys-color-on-primary'],
    ['primaryContainer', '--md-sys-color-primary-container'],
    ['onPrimaryContainer', '--md-sys-color-on-primary-container'],
    ['secondary', '--md-sys-color-secondary'],
    ['onSecondary', '--md-sys-color-on-secondary'],
    ['secondaryContainer', '--md-sys-color-secondary-container'],
    ['onSecondaryContainer', '--md-sys-color-on-secondary-container'],
    ['tertiary', '--md-sys-color-tertiary'],
    ['onTertiary', '--md-sys-color-on-tertiary'],
    ['tertiaryContainer', '--md-sys-color-tertiary-container'],
    ['onTertiaryContainer', '--md-sys-color-on-tertiary-container'],
    ['error', '--md-sys-color-error'],
    ['onError', '--md-sys-color-on-error'],
    ['errorContainer', '--md-sys-color-error-container'],
    ['onErrorContainer', '--md-sys-color-on-error-container'],
    ['surface', '--md-sys-color-surface'],
    ['onSurface', '--md-sys-color-on-surface'],
    ['surfaceVariant', '--md-sys-color-surface-variant'],
    ['onSurfaceVariant', '--md-sys-color-on-surface-variant'],
    ['outline', '--md-sys-color-outline'],
    ['outlineVariant', '--md-sys-color-outline-variant'],
    ['shadow', '--md-sys-color-shadow'],
    ['scrim', '--md-sys-color-scrim'],
    ['inverseSurface', '--md-sys-color-inverse-surface'],
    ['inverseOnSurface', '--md-sys-color-inverse-on-surface'],
    ['inversePrimary', '--md-sys-color-inverse-primary'],
  ]

  colorRoles.forEach(([role, varName]) => {
    const argb = scheme[role]
    if (typeof argb !== 'number') return
    vars[varName] = hexFromArgb(argb)
    // 额外输出 RGB 分量，供 rgba(..., alpha) 使用
    const rgb = rgbComponents(argb)
    vars[`${varName}-rgb`] = `${rgb.r}, ${rgb.g}, ${rgb.b}`
  })

  // surfaceContainer 系列由 neutral 色阶的固定色调映射生成
  const neutral = theme.palettes.neutral
  const containerTones = isDark
    ? {
        '--md-sys-color-surface-container': 12,
        '--md-sys-color-surface-container-high': 17,
        '--md-sys-color-surface-container-highest': 22,
      }
    : {
        '--md-sys-color-surface-container': 94,
        '--md-sys-color-surface-container-high': 92,
        '--md-sys-color-surface-container-highest': 90,
      }

  Object.entries(containerTones).forEach(([varName, tone]) => {
    const argb = neutral.tone(tone)
    vars[varName] = hexFromArgb(argb)
    const rgb = rgbComponents(argb)
    vars[`${varName}-rgb`] = `${rgb.r}, ${rgb.g}, ${rgb.b}`
  })

  // 主/次/第三色的色调阶（0-100）
  const tones = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 99, 100]
  const paletteNames: Array<[keyof typeof theme.palettes, string]> = [
    ['primary', 'primary'],
    ['secondary', 'secondary'],
    ['tertiary', 'tertiary'],
  ]

  paletteNames.forEach(([paletteKey, prefix]) => {
    const palette = theme.palettes[paletteKey]
    if (!palette) return
    tones.forEach((tone) => {
      vars[`--md-ref-palette-${prefix}-${tone}`] = hexFromArgb(
        palette.tone(tone)
      )
    })
  })

  return vars
}

let defaultThemeColors: Record<string, string> | undefined

function getDefaultThemeColors(): Record<string, string> {
  if (!defaultThemeColors) {
    try {
      defaultThemeColors = generateMonetTheme(DEFAULT_SEED, false)
    } catch {
      defaultThemeColors = {}
    }
  }
  return defaultThemeColors
}

/**
 * 获取主题颜色，失败时回退默认色
 * @param sourceColor 十六进制种子色
 * @param isDark 是否深色模式
 * @returns 始终可安全解构的 exportedColors
 */
export function getThemeColors(
  sourceColor: string = DEFAULT_SEED,
  isDark: boolean = false
): { exportedColors: Record<string, string> } {
  try {
    const exportedColors = generateMonetTheme(sourceColor, isDark)
    return { exportedColors }
  } catch (err) {
    console.warn('[getThemeColors]', err)
    return { exportedColors: getDefaultThemeColors() }
  }
}
