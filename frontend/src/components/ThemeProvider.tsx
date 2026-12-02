import { useEffect, useMemo, useState } from 'react'
import {
  useThemeStore,
  radiusPresetToPx,
  RADIUS_PRESETS,
} from '@/store/themeStore'
import { generateMonetTheme, getThemeColors } from '@/lib/monet'
import { DEFAULT_SEED, resolveEffectiveSeed } from '@/lib/themes'
import {
  computeEffectiveBackgroundRgb,
  contrastRatio,
  hexToRgb,
  relativeLuminance,
  sampleImageAverageColor,
  type RgbColor,
} from '@/lib/bgContrast'

/** 玻璃拟态变量，卸载时统一清理 */
const GLASS_VARS = [
  '--glass-strength',
  '--glass-strong-strength',
  '--glass-blur',
  '--glass-blur-strong',
  '--glass-blur-mask',
  '--glass-blur-loading',
  '--glass-bg',
  '--glass-border',
]

/** 圆角变量，卸载时统一清理 */
const RADIUS_VARS = [
  '--md-sys-shape-corner',
  '--md-sys-radius-small',
  '--md-sys-radius-medium',
  '--md-sys-radius-large',
  '--md-sys-radius-none',
]

/** 文字系中性色：背景被遮罩压暗或提亮时切换到对侧 scheme 的值 */
const ADAPTIVE_TEXT_VARS = [
  '--md-sys-color-on-surface',
  '--md-sys-color-on-surface-variant',
  '--md-sys-color-outline',
  '--md-sys-color-outline-variant',
]

/** --lt-glass-*：按含玻璃层的有效背景判定的文字色，供播放页等主题驱动面局部引用 */
const GLASS_TEXT_VARS = ADAPTIVE_TEXT_VARS.map(
  (v) => `--lt-glass${v.slice('--md-sys-color'.length)}`
)

/** --lt-raw-*：按原始背景（不含玻璃）判定的文字色，供音乐壳、顶栏等局部引用 */
const RAW_TEXT_VARS = ADAPTIVE_TEXT_VARS.map(
  (v) => `--lt-raw${v.slice('--md-sys-color'.length)}`
)

/** 默认壁纸路径，与 Layout 背景层的 fallback 一致 */
const DEFAULT_WALLPAPER = '/Nacho3.jpg'

/** 对侧文字色对比度需高出该值才切换，避免临界值附近来回跳变 */
const ADAPTIVE_SWITCH_MARGIN = 1

/** 是否为合法 hex 颜色，支持 3/6/8 位与 # 前缀 */
function isValidHexColor(color: string): boolean {
  if (typeof color !== 'string') return false
  return /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color.trim())
}

/** 生成 Monet scheme，失败返回空映射 */
function safeGenerateMonet(
  sourceColor: string,
  isDark: boolean
): Record<string, string> {
  try {
    return generateMonetTheme(sourceColor, isDark)
  } catch {
    return {}
  }
}

/** 由玻璃强度计算边框不透明度，保证边框可见 */
function glassBorderAlpha(strength: number): number {
  return Math.min(1, strength + 0.15)
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const {
    sourceColor,
    isDark,
    mode,
    colorIntensity,
    radius,
    glassStrength,
    glassBlur,
    backgroundImage,
    backgroundOpacity,
    backgroundWhiteOverlay,
    backgroundBlackOverlay,
  } = useThemeStore()

  const safeSourceColor = isValidHexColor(sourceColor)
    ? sourceColor
    : DEFAULT_SEED

  // auto 模式跟随系统深浅偏好，系统切换时直接改 isDark，各消费方无感
  useEffect(() => {
    if (mode !== 'auto') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const { isDark: current } = useThemeStore.getState()
      if (current !== mq.matches) {
        useThemeStore.setState({ isDark: mq.matches })
      }
    }
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [mode])

  /** 浅/深两套 scheme，颜色强度先与各基底混合成实际种子 */
  const schemes = useMemo(
    () => ({
      light: safeGenerateMonet(
        resolveEffectiveSeed(safeSourceColor, false, colorIntensity),
        false
      ),
      dark: safeGenerateMonet(
        resolveEffectiveSeed(safeSourceColor, true, colorIntensity),
        true
      ),
    }),
    [safeSourceColor, colorIntensity]
  )

  /** 壁纸平均色，null 表示跨域或加载失败，自适应按壁纸不改变底色处理 */
  const [wallpaperRgb, setWallpaperRgb] = useState<RgbColor | null>(null)

  // 壁纸平均色采样，URL 变化时重新采样
  useEffect(() => {
    let cancelled = false
    const url = backgroundImage ?? DEFAULT_WALLPAPER
    void sampleImageAverageColor(url).then((rgb) => {
      if (cancelled) return
      setWallpaperRgb((prev) => {
        if (prev === rgb) return prev
        if (
          prev &&
          rgb &&
          prev.r === rgb.r &&
          prev.g === rgb.g &&
          prev.b === rgb.b
        )
          return prev
        return rgb
      })
    })
    return () => {
      cancelled = true
    }
  }, [backgroundImage])

  // 应用 Material You CSS 变量
  useEffect(() => {
    const root = document.documentElement
    const result = getThemeColors(
      resolveEffectiveSeed(safeSourceColor, isDark, colorIntensity),
      isDark
    )
    const colors = result?.exportedColors ?? {}

    Object.entries(colors).forEach(([key, value]) => {
      root.style.setProperty(key, value)
    })

    // 根节点保留 scheme 原生文字色；需要自适应的场景各自引用判定结果：
    // --lt-raw-* 供文字直接坐在壁纸上的页面，--lt-glass-* 供坐在冰霜面板上的播放页
    const currentScheme = isDark ? schemes.dark : schemes.light
    const oppositeScheme = isDark ? schemes.light : schemes.dark
    const currentTextHex = currentScheme['--md-sys-color-on-surface']
    const oppositeTextHex = oppositeScheme['--md-sys-color-on-surface']
    if (currentTextHex && oppositeTextHex) {
      const baseBgParams = {
        surfaceHex: colors['--md-sys-color-surface'] ?? '#ffffff',
        wallpaperRgb,
        wallpaperOpacity: backgroundImage
          ? backgroundOpacity
          : Math.min(backgroundOpacity, 0.85),
        whiteAlpha: backgroundWhiteOverlay,
        blackAlpha: backgroundBlackOverlay,
      }
      const currentTextLum = relativeLuminance(
        hexToRgb(currentTextHex) ?? { r: 0, g: 0, b: 0 }
      )
      const oppositeTextLum = relativeLuminance(
        hexToRgb(oppositeTextHex) ?? { r: 255, g: 255, b: 255 }
      )

      // 原始背景判定 → --lt-raw-*
      const rawBgLum = relativeLuminance(
        computeEffectiveBackgroundRgb(baseBgParams)
      )
      const rawScheme =
        contrastRatio(oppositeTextLum, rawBgLum) -
          contrastRatio(currentTextLum, rawBgLum) >=
        ADAPTIVE_SWITCH_MARGIN
          ? oppositeScheme
          : currentScheme
      ADAPTIVE_TEXT_VARS.forEach((v) => {
        if (rawScheme[v]) {
          root.style.setProperty(
            `--lt-raw${v.slice('--md-sys-color'.length)}`,
            rawScheme[v]
          )
        }
      })

      // 含玻璃层背景判定 → --lt-glass-*
      const glassRgb = hexToRgb(colors['--md-sys-color-surface-container'])
      const glassBgLum = relativeLuminance(
        computeEffectiveBackgroundRgb({
          ...baseBgParams,
          glassRgb,
          glassAlpha: glassStrength,
        })
      )
      const glassScheme =
        contrastRatio(oppositeTextLum, glassBgLum) -
          contrastRatio(currentTextLum, glassBgLum) >=
        ADAPTIVE_SWITCH_MARGIN
          ? oppositeScheme
          : currentScheme
      ADAPTIVE_TEXT_VARS.forEach((v) => {
        if (glassScheme[v]) {
          root.style.setProperty(
            `--lt-glass${v.slice('--md-sys-color'.length)}`,
            glassScheme[v]
          )
        }
      })
    }

    // 形状与玻璃拟态辅助变量
    const radiusPx = radiusPresetToPx(radius)
    root.style.setProperty('--md-sys-shape-corner', `${radiusPx}px`)
    RADIUS_PRESETS.forEach((preset) => {
      root.style.setProperty(
        `--md-sys-radius-${preset.value}`,
        `${preset.px}px`
      )
    })
    root.style.setProperty('--glass-strength', String(glassStrength))
    root.style.setProperty(
      '--glass-strong-strength',
      String(Math.min(0.95, glassStrength + 0.25))
    )

    // 玻璃模糊统一由主题设置驱动，避免各组件自行 calc 缩放
    root.style.setProperty('--glass-blur', `${glassBlur}px`)
    root.style.setProperty(
      '--glass-blur-strong',
      `${Math.min(40, glassBlur + 4)}px`
    )
    root.style.setProperty(
      '--glass-blur-mask',
      `${Math.max(0, Math.round(glassBlur * 0.4))}px`
    )
    root.style.setProperty(
      '--glass-blur-loading',
      `${Math.max(0, Math.round(glassBlur * 0.2))}px`
    )

    // 玻璃背景色跟随主题透明度与 surface 色
    const rgb = colors['--md-sys-color-surface-container-rgb']
    root.style.setProperty('--glass-bg', `rgba(${rgb}, ${glassStrength})`)
    root.style.setProperty(
      '--glass-border',
      `rgba(${rgb}, ${glassBorderAlpha(glassStrength)})`
    )

    // 同步 .dark 类到 html 元素
    if (isDark) {
      root.classList.add('dark')
    } else {
      root.classList.remove('dark')
    }

    // 组件卸载时清除所有由本组件设置的 inline 样式变量
    return () => {
      Object.keys(colors).forEach((key) => {
        root.style.removeProperty(key)
      })
      GLASS_TEXT_VARS.forEach((key) => root.style.removeProperty(key))
      RAW_TEXT_VARS.forEach((key) => root.style.removeProperty(key))
      RADIUS_VARS.forEach((key) => root.style.removeProperty(key))
      GLASS_VARS.forEach((key) => root.style.removeProperty(key))
      root.classList.remove('dark')
    }
  }, [
    safeSourceColor,
    isDark,
    colorIntensity,
    radius,
    glassStrength,
    glassBlur,
    schemes,
    wallpaperRgb,
    backgroundImage,
    backgroundOpacity,
    backgroundWhiteOverlay,
    backgroundBlackOverlay,
  ])

  return <>{children}</>
}
