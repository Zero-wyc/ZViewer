import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { DEFAULT_SEED, isValidSeedColor, normalizeHexColor } from '@/lib/themes'

export type RadiusPreset = 'small' | 'medium' | 'large' | 'none'

/** 主题深浅模式：auto 跟随系统偏好 */
export type ThemeColorMode = 'auto' | 'light' | 'dark'

/** 自定义色板容量上限，防 localStorage 无限膨胀 */
export const MAX_CUSTOM_COLORS = 24

/** 读取系统深色偏好，matchMedia 不可用时按浅色 */
function systemPrefersDark(): boolean {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

export const RADIUS_PRESETS: {
  value: RadiusPreset
  label: string
  px: number
}[] = [
  { value: 'none', label: '无', px: 0 },
  { value: 'small', label: '小', px: 8 },
  { value: 'medium', label: '中', px: 16 },
  { value: 'large', label: '大', px: 28 },
]

export const DEFAULT_RADIUS_PRESET: RadiusPreset = 'medium'

export function radiusPresetToPx(preset: RadiusPreset): number {
  return RADIUS_PRESETS.find((p) => p.value === preset)?.px ?? 16
}

/** 旧版存储的数值 radius 迁移为最近的预设 */
function migrateRadius(value: unknown): RadiusPreset {
  if (
    typeof value === 'string' &&
    RADIUS_PRESETS.some((p) => p.value === value)
  ) {
    return value as RadiusPreset
  }
  const num = typeof value === 'number' ? value : Number(value)
  if (Number.isNaN(num)) return DEFAULT_RADIUS_PRESET
  const nearest = RADIUS_PRESETS.reduce((prev, curr) =>
    Math.abs(curr.px - num) < Math.abs(prev.px - num) ? curr : prev
  )
  return nearest.value
}

/** Monet 主题状态 */
interface ThemeState {
  /** 种子颜色，Material You 据此生成完整色板 */
  sourceColor: string
  /** 是否深色，由 mode 与系统偏好物化，消费方无需处理 auto */
  isDark: boolean
  /** 深浅模式，持久化；isDark 为其派生值 */
  mode: ThemeColorMode
  /** 自定义色板，持久化，小写 #rrggbb */
  customColors: string[]
  /**
   * 颜色强度 0-100，种子色与深浅基底中性色的混合比例，100 = 纯种子色
   *
   * ThemeProvider 经 resolveEffectiveSeed 合成 Monet 色板的输入
   */
  colorIntensity: number
  /** 圆角预设 */
  radius: RadiusPreset
  /** 玻璃拟态背景透明度，0-1 */
  glassStrength: number
  /** 玻璃拟态模糊度，0-40px */
  glassBlur: number
  /** 精简动画：去掉 blur/3D/rotate 等效果，只留基础淡入与微交互 */
  reducedMotion: boolean
  /** 禁用全局 hover 位移（translate/scale），不影响其他动画与玻璃效果 */
  disableHoverTransform: boolean

  /** 自定义背景图片，URL 或 Base64，null 表示未设置 */
  backgroundImage: string | null
  /** 背景模糊度 0~20px */
  backgroundBlur: number
  /** 一起听模式的背景模糊度 0~20px，独立调节 */
  listenTogetherBlur: number
  /** 背景透明度 0~1（历史字段，面板已改为白/黑遮罩调节） */
  backgroundOpacity: number
  /** 白遮罩强度 0~1，位于背景图之上、内容层之下 */
  backgroundWhiteOverlay: number
  /** 黑遮罩强度 0~1，位于背景图之上、内容层之下 */
  backgroundBlackOverlay: number
  /** 背景水平位置 -100~100% */
  backgroundPositionX: number
  /** 背景垂直位置 -100~100% */
  backgroundPositionY: number
  /** 背景缩放 0.5~2 */
  backgroundScale: number
  /** 背景旋转角度 0~360° */
  backgroundRotate: number

  /** 精简动画关闭前的参数快照，不持久化 */
  _reducedMotionPrev: {
    glassStrength: number
    glassBlur: number
    backgroundBlur: number
    listenTogetherBlur: number
  }

  setSourceColor: (color: string) => void
  /** auto 时 isDark 取当前系统偏好 */
  setMode: (mode: ThemeColorMode) => void
  /** 添加自定义颜色，去重、规范化为 #rrggbb，超出容量挤掉最早一条 */
  addCustomColor: (color: string) => void
  removeCustomColor: (color: string) => void
  /**
   * 原位替换收藏色板中的一个颜色，保持其在色板中的位置
   *
   * 仅供取色页「编辑已有收藏」调用，普通选色不得触碰色板
   */
  updateCustomColor: (oldColor: string, newColor: string) => void
  /** 颜色强度 0-100，越界夹取 */
  setColorIntensity: (value: number) => void
  toggleDark: () => void
  setDark: (value: boolean) => void
  setRadius: (value: RadiusPreset) => void
  setGlassStrength: (value: number) => void
  setGlassBlur: (value: number) => void
  setReducedMotion: (value: boolean) => void
  setDisableHoverTransform: (value: boolean) => void
  setBackgroundImage: (value: string | null) => void
  setBackgroundBlur: (value: number) => void
  setListenTogetherBlur: (value: number) => void
  setBackgroundOpacity: (value: number) => void
  setBackgroundWhiteOverlay: (value: number) => void
  setBackgroundBlackOverlay: (value: number) => void
  setBackgroundPositionX: (value: number) => void
  setBackgroundPositionY: (value: number) => void
  setBackgroundScale: (value: number) => void
  setBackgroundRotate: (value: number) => void
}

export const useThemeStore = create<ThemeState>()(
  persist(
    (set) => ({
      sourceColor: DEFAULT_SEED,
      isDark: false,
      mode: 'light' as ThemeColorMode,
      customColors: [] as string[],
      colorIntensity: 100,
      radius: DEFAULT_RADIUS_PRESET,
      glassStrength: 0.6,
      glassBlur: 12,
      reducedMotion: false,
      disableHoverTransform: false,
      backgroundImage: null,
      backgroundBlur: 13,
      listenTogetherBlur: 0,
      backgroundOpacity: 1,
      backgroundWhiteOverlay: 0,
      backgroundBlackOverlay: 0,
      backgroundPositionX: 0,
      backgroundPositionY: 0,
      backgroundScale: 1,
      backgroundRotate: 0,
      _reducedMotionPrev: {
        glassStrength: 0.6,
        glassBlur: 12,
        backgroundBlur: 13,
        listenTogetherBlur: 0,
      },

      setSourceColor: (color: string) => set({ sourceColor: color }),
      setMode: (mode: ThemeColorMode) =>
        set({
          mode,
          // auto 物化为当前系统偏好
          isDark: mode === 'auto' ? systemPrefersDark() : mode === 'dark',
        }),
      addCustomColor: (color: string) => {
        const hex = normalizeHexColor(color)
        if (!hex || !isValidSeedColor(hex)) return
        set((state) => {
          if (state.customColors.includes(hex)) return state
          const next = [hex, ...state.customColors]
          return { customColors: next.slice(0, MAX_CUSTOM_COLORS) }
        })
      },
      removeCustomColor: (color: string) => {
        const hex = normalizeHexColor(color)
        if (!hex) return
        set((state) => ({
          customColors: state.customColors.filter((c) => c !== hex),
        }))
      },
      updateCustomColor: (oldColor: string, newColor: string) => {
        const oldHex = normalizeHexColor(oldColor)
        const newHex = normalizeHexColor(newColor)
        if (!oldHex || !newHex || oldHex === newHex) return
        set((state) => {
          // 目标色已是其他收藏条目时拒绝，避免重复条目
          if (state.customColors.some((c) => c === newHex && c !== oldHex)) {
            return state
          }
          return {
            customColors: state.customColors.map((c) =>
              c === oldHex ? newHex : c
            ),
          }
        })
      },
      setColorIntensity: (value: number) =>
        set({
          colorIntensity: Math.min(100, Math.max(0, Math.round(value))),
        }),
      toggleDark: () =>
        set((state) => ({
          isDark: !state.isDark,
          mode: !state.isDark ? 'dark' : 'light',
        })),
      setDark: (value: boolean) =>
        set({ isDark: value, mode: value ? 'dark' : 'light' }),
      setRadius: (value: RadiusPreset) => set({ radius: value }),
      setGlassStrength: (value: number) => set({ glassStrength: value }),
      setGlassBlur: (value: number) => set({ glassBlur: value }),
      setReducedMotion: (value: boolean) =>
        set((state) => {
          if (value) {
            // 开启时快照当前参数，并锁定玻璃不透明、无模糊
            return {
              reducedMotion: true,
              _reducedMotionPrev: {
                glassStrength: state.glassStrength,
                glassBlur: state.glassBlur,
                backgroundBlur: state.backgroundBlur,
                listenTogetherBlur: state.listenTogetherBlur,
              },
              glassStrength: 1,
              glassBlur: 0,
              backgroundBlur: 0,
              listenTogetherBlur: 0,
            }
          }
          const prev = state._reducedMotionPrev
          return {
            reducedMotion: false,
            glassStrength: prev.glassStrength,
            glassBlur: prev.glassBlur,
            backgroundBlur: prev.backgroundBlur,
            listenTogetherBlur: prev.listenTogetherBlur,
          }
        }),
      setBackgroundImage: (value: string | null) =>
        set({ backgroundImage: value }),
      setDisableHoverTransform: (value: boolean) =>
        set({ disableHoverTransform: value }),
      setBackgroundBlur: (value: number) => set({ backgroundBlur: value }),
      setListenTogetherBlur: (value: number) =>
        set({ listenTogetherBlur: value }),
      setBackgroundOpacity: (value: number) =>
        set({ backgroundOpacity: value }),
      setBackgroundWhiteOverlay: (value: number) =>
        set({ backgroundWhiteOverlay: value }),
      setBackgroundBlackOverlay: (value: number) =>
        set({ backgroundBlackOverlay: value }),
      setBackgroundPositionX: (value: number) =>
        set({ backgroundPositionX: value }),
      setBackgroundPositionY: (value: number) =>
        set({ backgroundPositionY: value }),
      setBackgroundScale: (value: number) => set({ backgroundScale: value }),
      setBackgroundRotate: (value: number) => set({ backgroundRotate: value }),
    }),
    {
      name: 'zcontrol-theme-storage',
      partialize: (state) => ({
        sourceColor: state.sourceColor,
        isDark: state.isDark,
        mode: state.mode,
        customColors: state.customColors,
        colorIntensity: state.colorIntensity,
        radius: state.radius,
        glassStrength: state.glassStrength,
        glassBlur: state.glassBlur,
        reducedMotion: state.reducedMotion,
        disableHoverTransform: state.disableHoverTransform,
        // 背景图持久化 URL 或 base64，上传图片限制 5MB
        backgroundImage: state.backgroundImage,
        backgroundBlur: state.backgroundBlur,
        listenTogetherBlur: state.listenTogetherBlur,
        backgroundOpacity: state.backgroundOpacity,
        backgroundWhiteOverlay: state.backgroundWhiteOverlay,
        backgroundBlackOverlay: state.backgroundBlackOverlay,
        backgroundPositionX: state.backgroundPositionX,
        backgroundPositionY: state.backgroundPositionY,
        backgroundScale: state.backgroundScale,
        backgroundRotate: state.backgroundRotate,
        // _reducedMotionPrev 不持久化，仅运行时缓存
      }),
      merge: (persisted, current) => {
        const p = persisted as Partial<ThemeState>
        return {
          ...current,
          ...p,
          radius: migrateRadius(p.radius),
          // 旧版存储只有 isDark，迁移为显式 mode，不猜 auto
          mode:
            p.mode ??
            (p.isDark === undefined ? 'light' : p.isDark ? 'dark' : 'light'),
        }
      },
    }
  )
)
