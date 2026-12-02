/**
 * 主题色编辑左栏（主题菜单一级栏位，打开即展开）
 * 数据流单一：UI 动作只调用显式 store action，sourceColor 是唯一写入口
 * 取色页实时写 store 预览，取消时恢复进入前颜色；存为新色与更新收藏分开
 */
import { useCallback, useRef, useState } from 'react'
import {
  Sparkles,
  Sun,
  Moon,
  Plus,
  Minus,
  Dices,
  Check,
  Pipette,
  Trash2,
} from 'lucide-react'
import { useThemeStore } from '@/store/themeStore'
import { Slider } from '@/components/ui/Slider'
import {
  DEFAULT_SEED,
  EDITOR_PRESET_COLORS,
  hexToHsv,
  hsvToHex,
  normalizeHexColor,
  resolveEffectiveSeed,
  type HsvColor,
} from '@/lib/themes'
import { hexToRgb, relativeLuminance } from '@/lib/bgContrast'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

/** 取色页 HSV 兜底值 */
const FALLBACK_HSV: HsvColor = { h: 214, s: 90, v: 80 }

/** 面板展开宽度（px），与自定义背景侧面板同级 */
const PANEL_WIDTH = 300

/** 强度 [±] 微调步长（连续调节由滑块承担） */
const INTENSITY_STEP = 5

/** 预览波浪线 SVG（Zen 编辑器同款 path，viewBox 0 0 100 20） */
const WAVE_PATH = 'M0,10 Q25,0 50,10 T100,10'

/** 深浅模式圆钮，✨ 表示跟随系统 */
const MODE_BUTTONS = [
  { value: 'auto', icon: Sparkles, label: '跟随系统' },
  { value: 'light', icon: Sun, label: '浅色' },
  { value: 'dark', icon: Moon, label: '深色' },
] as const

/** 按背景亮度返回可读的文字/指针颜色 */
function onColorFor(hex: string): string {
  const rgb = hexToRgb(hex)
  if (!rgb) return '#ffffff'
  return relativeLuminance(rgb) > 0.4 ? '#1a1a1c' : '#ffffff'
}

export function CustomColorPanel({ open }: { open: boolean }) {
  const sourceColor = useThemeStore((s) => s.sourceColor)
  const setSourceColor = useThemeStore((s) => s.setSourceColor)
  const mode = useThemeStore((s) => s.mode)
  const setMode = useThemeStore((s) => s.setMode)
  const isDark = useThemeStore((s) => s.isDark)
  const colorIntensity = useThemeStore((s) => s.colorIntensity)
  const setColorIntensity = useThemeStore((s) => s.setColorIntensity)
  const customColors = useThemeStore((s) => s.customColors)
  const addCustomColor = useThemeStore((s) => s.addCustomColor)
  const removeCustomColor = useThemeStore((s) => s.removeCustomColor)
  const updateCustomColor = useThemeStore((s) => s.updateCustomColor)

  /** 当前主题种子色，非法持久化值退回默认种子 */
  const currentHex = normalizeHexColor(sourceColor) ?? DEFAULT_SEED
  /** 实际生效色，强度混合后与全局主题同值 */
  const effectiveHex = resolveEffectiveSeed(currentHex, isDark, colorIntensity)
  /** 当前色是否已被收藏，控制删除按钮与选中态 */
  const currentIsCustom = customColors.includes(currentHex)

  // 本地页面状态，open 重新展开时复位到编辑器页
  const [page, setPage] = useState<'editor' | 'picker'>('editor')
  /** 取色页草稿（HSV），拖动时同步写 store 实现实时预览 */
  const [draft, setDraft] = useState<HsvColor>(FALLBACK_HSV)
  const draftHex = hsvToHex(draft.h, draft.s, draft.v)
  const [hexText, setHexText] = useState(DEFAULT_SEED)
  /** 进入取色页时的颜色（「取消」恢复点） */
  const restoreHexRef = useRef(DEFAULT_SEED)
  /** 进入取色页时的收藏条目，null 表示不处于编辑收藏场景 */
  const [editingHex, setEditingHex] = useState<string | null>(null)

  // 渲染期状态调整：左栏重新展开瞬间复位
  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (open) {
      setPage('editor')
      setEditingHex(null)
    }
  }

  // 色板圆点与随机色共用的唯一写路径
  const applyColor = useCallback(
    (hex: string) => {
      const normalized = normalizeHexColor(hex)
      if (!normalized) return
      setSourceColor(normalized)
    },
    [setSourceColor]
  )

  /** 随机主题色（舒适区间随机 HSV） */
  const randomColor = useCallback(() => {
    applyColor(
      hsvToHex(
        Math.random() * 360,
        55 + Math.random() * 30,
        42 + Math.random() * 20
      )
    )
  }, [applyColor])

  /** 只把当前色移出收藏板，不改变正在使用的主题色 */
  const removeCurrent = useCallback(() => {
    if (!currentIsCustom) return
    removeCustomColor(currentHex)
  }, [currentHex, currentIsCustom, removeCustomColor])

  /** 进入取色页：记录恢复点与可更新条目（当前色是收藏色时） */
  const openPicker = useCallback(() => {
    restoreHexRef.current = currentHex
    setEditingHex(currentIsCustom ? currentHex : null)
    setDraft(hexToHsv(currentHex) ?? FALLBACK_HSV)
    setHexText(currentHex)
    setPage('picker')
  }, [currentHex, currentIsCustom])

  /** 取色页统一改色（实时预览写 store；HSV 状态仅驱动取色器自身） */
  const applyPick = useCallback(
    (h: number, s: number, v: number) => {
      const next: HsvColor = {
        h: ((h % 360) + 360) % 360,
        s: Math.min(100, Math.max(0, s)),
        v: Math.min(100, Math.max(0, v)),
      }
      const hex = hsvToHex(next.h, next.s, next.v)
      setDraft(next)
      setHexText(hex)
      setSourceColor(hex)
    },
    [setSourceColor]
  )

  /** 保存为新增收藏；重复色由 addCustomColor 去重 */
  const saveAsNew = useCallback(() => {
    addCustomColor(draftHex)
    setPage('editor')
  }, [addCustomColor, draftHex])

  const updateExisting = useCallback(() => {
    if (!editingHex) return
    updateCustomColor(editingHex, draftHex)
    setPage('editor')
  }, [draftHex, editingHex, updateCustomColor])

  /** 颜色已在收藏板中时禁用保存，避免重复或静默失败 */
  const draftAlreadySaved = customColors.includes(draftHex)

  /** 「取消」：恢复进入前颜色 + 回编辑器页 */
  const cancelPick = useCallback(() => {
    applyColor(restoreHexRef.current)
    setPage('editor')
  }, [applyColor])

  const adjustIntensity = useCallback(
    (delta: number) => {
      setColorIntensity(colorIntensity + delta)
    },
    [colorIntensity, setColorIntensity]
  )

  /** 收藏圆点渲染列表：过滤掉与预设色重合的条目（避免同色双圆点） */
  const savedSwatches = customColors.filter(
    (c) => !EDITOR_PRESET_COLORS.some((p) => p.color === c.toLowerCase())
  )

  const svRef = useRef<HTMLDivElement>(null)
  const applySvPointer = useCallback(
    (clientX: number, clientY: number) => {
      const el = svRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const s = ((clientX - rect.left) / rect.width) * 100
      const v = (1 - (clientY - rect.top) / rect.height) * 100
      applyPick(draft.h, s, v)
    },
    [applyPick, draft.h]
  )
  const hueRef = useRef<HTMLDivElement>(null)
  const applyHuePointer = useCallback(
    (clientX: number) => {
      const el = hueRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      applyPick(((clientX - rect.left) / rect.width) * 360, draft.s, draft.v)
    },
    [applyPick, draft.s, draft.v]
  )
  const handleHexText = (raw: string) => {
    setHexText(raw)
    if (/^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(raw.trim())) {
      const hsv = hexToHsv(raw)
      if (hsv) applyPick(hsv.h, hsv.s, hsv.v)
    }
  }

  return (
    /* 绝对定位层，与自定义背景面板共用 Header 侧面板位槽；open 时滑入，收起时右移藏到主面板后方 */
    <div
      className="absolute inset-y-0 right-0 overflow-hidden"
      style={{
        width: PANEL_WIDTH,
        transform: open ? 'translateX(0)' : 'translateX(300px)',
        transition: 'transform 240ms var(--ease-out-expo)',
      }}
    >
      <div className="flex h-full w-[300px] flex-col overflow-y-auto border-r border-[var(--glass-border)] p-4">
        {page === 'editor' ? (
          <>
            {/* 模式切换：跟随系统 / 浅色 / 深色 */}
            <div
              className="zen-stagger-fade-up flex shrink-0 items-center justify-center gap-3"
              style={{ '--stagger-delay': '0ms' } as React.CSSProperties}
            >
              {MODE_BUTTONS.map((btn) => {
                const active = mode === btn.value
                const Icon = btn.icon
                return (
                  <button
                    key={btn.value}
                    type="button"
                    aria-pressed={active}
                    aria-label={t(btn.label)}
                    title={t(btn.label)}
                    onClick={() => setMode(btn.value)}
                    className={cn(
                      'flex h-10 w-10 items-center justify-center rounded-full transition-all duration-200',
                      active
                        ? 'scale-105 shadow-sm'
                        : 'opacity-45 hover:scale-110 hover:opacity-85'
                    )}
                    style={{
                      backgroundColor: active
                        ? 'var(--md-sys-color-primary-container)'
                        : 'var(--md-sys-color-surface-container-high)',
                    }}
                  >
                    <Icon
                      className="h-[18px] w-[18px]"
                      style={{
                        color: active
                          ? 'var(--md-sys-color-on-primary-container)'
                          : 'var(--md-sys-color-on-surface)',
                      }}
                    />
                  </button>
                )
              })}
            </div>

            {/* 自定义颜色：操作行与强度滑块 */}
            <button
              type="button"
              onClick={openPicker}
              className="zen-stagger-fade-up mt-4 flex w-full shrink-0 cursor-pointer items-center justify-center rounded-lg py-1 text-sm font-medium transition-colors hover:bg-[var(--md-sys-color-surface-container-high)]"
              style={
                {
                  '--stagger-delay': '45ms',
                  color: 'var(--md-sys-color-on-surface-variant)',
                } as React.CSSProperties
              }
            >
              {t('点击添加颜色')}
            </button>
            <div
              className="zen-stagger-fade-up mt-2 flex shrink-0 items-center justify-center gap-1.5"
              style={{ '--stagger-delay': '90ms' } as React.CSSProperties}
            >
              <ActionIconButton
                title={t('减弱颜色强度（当前 {{colorIntensity}}%）', {
                  colorIntensity,
                })}
                onClick={() => adjustIntensity(-INTENSITY_STEP)}
                disabled={colorIntensity <= 0}
              >
                <Minus className="h-4 w-4" />
              </ActionIconButton>
              <ActionIconButton
                title={t('增强颜色强度（当前 {{colorIntensity}}%）', {
                  colorIntensity,
                })}
                onClick={() => adjustIntensity(INTENSITY_STEP)}
                disabled={colorIntensity >= 100}
              >
                <Plus className="h-4 w-4" />
              </ActionIconButton>
              <ActionIconButton title={t('打开取色器')} onClick={openPicker}>
                <Pipette className="h-4 w-4" />
              </ActionIconButton>
              <ActionIconButton title={t('随机主题色')} onClick={randomColor}>
                <Dices className="h-4 w-4" />
              </ActionIconButton>
              <ActionIconButton
                title={
                  currentIsCustom
                    ? t('从收藏色板移除当前颜色')
                    : t('当前颜色未被收藏')
                }
                onClick={removeCurrent}
                disabled={!currentIsCustom}
              >
                <Trash2 className="h-4 w-4" />
              </ActionIconButton>
            </div>
            <div
              className="zen-stagger-fade-up mt-2 shrink-0 px-1"
              style={{ '--stagger-delay': '135ms' } as React.CSSProperties}
            >
              <Slider
                size="sm"
                label={t('颜色强度')}
                value={colorIntensity}
                min={0}
                max={100}
                step={1}
                valueFormatter={(v) => `${v}%`}
                onChange={setColorIntensity}
              />
            </div>

            {/* 预设色板 */}
            <div className="mt-4 grid shrink-0 grid-cols-5 gap-2.5">
              {EDITOR_PRESET_COLORS.map((preset, i) => (
                <SwatchDot
                  key={preset.color}
                  color={preset.color}
                  name={t(preset.name)}
                  active={currentHex === preset.color.toLowerCase()}
                  delay={180 + i * 35}
                  onPick={() => applyColor(preset.color)}
                />
              ))}
            </div>

            {/* 我的收藏 */}
            {savedSwatches.length > 0 && (
              <div className="mt-4 shrink-0">
                <div
                  className="zen-stagger-fade-up mb-2 flex items-center gap-2 px-0.5"
                  style={{ '--stagger-delay': '260ms' } as React.CSSProperties}
                >
                  <span
                    className="text-xs font-medium"
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    {t('我的颜色')}
                  </span>
                  <span
                    className="rounded-full px-1.5 py-px text-[10px] tabular-nums"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    {savedSwatches.length}
                  </span>
                  <span
                    className="h-px flex-1"
                    style={{
                      background:
                        'linear-gradient(to right, color-mix(in srgb, var(--md-sys-color-outline) 35%, transparent), transparent)',
                    }}
                    aria-hidden="true"
                  />
                </div>
                <div className="grid grid-cols-5 gap-2.5">
                  {savedSwatches.map((c, i) => (
                    <SwatchDot
                      key={c}
                      color={c}
                      name={t('收藏的颜色')}
                      active={currentHex === c}
                      delay={300 + i * 35}
                      onPick={() => applyColor(c)}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* 实时预览，显示实际生效色 */}
            <div
              className="zen-stagger-fade-up mt-6 flex shrink-0 flex-col items-center"
              style={
                {
                  '--stagger-delay': savedSwatches.length ? '380ms' : '260ms',
                } as React.CSSProperties
              }
            >
              <svg
                viewBox="0 0 100 20"
                preserveAspectRatio="none"
                className="block h-10 w-full"
                aria-hidden="true"
              >
                <path
                  d={WAVE_PATH}
                  fill="none"
                  stroke={effectiveHex}
                  strokeWidth={2}
                  strokeLinecap="round"
                  style={{ transition: 'stroke 0.3s ease' }}
                />
              </svg>
              <span
                className="mt-4 block h-16 w-16 rounded-full transition-all duration-300"
                style={{
                  background: `radial-gradient(circle at 32% 28%, rgba(255,255,255,0.32), rgba(255,255,255,0) 45%), ${effectiveHex}`,
                  border: '2px solid var(--md-sys-color-outline-variant)',
                  boxShadow: `0 6px 18px -6px ${effectiveHex}66, 0 1px 3px rgba(0,0,0,0.12)`,
                }}
                aria-hidden="true"
              />
              <span
                className="mt-2.5 text-xs tabular-nums"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {currentHex}
                {colorIntensity < 100 && (
                  <span className="ml-1 opacity-70">
                    {t('· 强度 {{colorIntensity}}%', { colorIntensity })}
                  </span>
                )}
              </span>
            </div>
          </>
        ) : (
          /* 取色页：SV 区、色相条、Hex 输入与保存 */
          <>
            <div
              ref={svRef}
              className="relative h-48 w-full shrink-0 cursor-crosshair select-none overflow-hidden rounded-xl shadow-inner"
              style={{
                backgroundColor: hsvToHex(draft.h, 100, 100),
                backgroundImage:
                  'linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, rgba(255,255,255,0))',
                touchAction: 'none',
              }}
              role="slider"
              aria-label={t('饱和度与明度')}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId)
                applySvPointer(e.clientX, e.clientY)
              }}
              onPointerMove={(e) => {
                if (
                  e.buttons === 0 ||
                  !e.currentTarget.hasPointerCapture(e.pointerId)
                )
                  return
                applySvPointer(e.clientX, e.clientY)
              }}
            >
              <span
                className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-md transition-colors"
                style={{
                  left: `${draft.s}%`,
                  top: `${100 - draft.v}%`,
                  backgroundColor: draftHex,
                  borderColor: '#ffffff',
                }}
                aria-hidden="true"
              />
            </div>

            <div
              ref={hueRef}
              className="relative mt-3 h-3 w-full shrink-0 cursor-pointer select-none rounded-full"
              style={{
                background:
                  'linear-gradient(to right, #ff0000, #ffff00, #00ff00, #00ffff, #0000ff, #ff00ff, #ff0000)',
                touchAction: 'none',
              }}
              role="slider"
              aria-label={t('色相')}
              aria-valuemin={0}
              aria-valuemax={360}
              aria-valuenow={Math.round(draft.h)}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId)
                applyHuePointer(e.clientX)
              }}
              onPointerMove={(e) => {
                if (
                  e.buttons === 0 ||
                  !e.currentTarget.hasPointerCapture(e.pointerId)
                )
                  return
                applyHuePointer(e.clientX)
              }}
            >
              <span
                className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-md transition-colors"
                style={{
                  left: `${(draft.h / 360) * 100}%`,
                  backgroundColor: hsvToHex(draft.h, 100, 100),
                  borderColor: '#ffffff',
                }}
                aria-hidden="true"
              />
            </div>

            {/* 当前色预览与 Hex 输入 */}
            <div className="mt-3 flex items-center gap-2">
              <span
                className="h-8 w-8 shrink-0 rounded-full border transition-colors"
                style={{
                  background: `radial-gradient(circle at 32% 28%, rgba(255,255,255,0.3), rgba(255,255,255,0) 45%), ${draftHex}`,
                  borderColor: 'var(--md-sys-color-outline)',
                }}
                aria-hidden="true"
              />
              <input
                type="text"
                value={hexText}
                onChange={(e) => handleHexText(e.target.value)}
                spellCheck={false}
                aria-label={t('Hex 颜色值')}
                className="h-8 w-full min-w-0 flex-1 rounded-md px-2 text-xs tabular-nums outline-none"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container-high)',
                  color: 'var(--md-sys-color-on-surface)',
                  border: '1px solid var(--md-sys-color-outline-variant)',
                }}
              />
            </div>

            {/* 取消时恢复进入前颜色；保存分存为新色与更新收藏 */}
            <div className="mt-4 flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={cancelPick}
                className="h-9 flex-1 rounded-full text-sm font-medium transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {t('取消')}
              </button>
              <button
                type="button"
                onClick={saveAsNew}
                disabled={draftAlreadySaved}
                title={
                  draftAlreadySaved
                    ? t('该颜色已在收藏板中')
                    : t('加入收藏色板')
                }
                className={cn(
                  'h-9 flex-1 rounded-full text-sm font-medium transition-colors',
                  draftAlreadySaved
                    ? 'cursor-not-allowed opacity-35'
                    : 'hover:bg-[var(--md-sys-color-surface-container-highest)] active:scale-[0.98]'
                )}
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {editingHex ? t('存为新色') : t('收藏')}
              </button>
              {editingHex && (
                <button
                  type="button"
                  onClick={updateExisting}
                  disabled={draftAlreadySaved}
                  title={
                    draftAlreadySaved
                      ? draftHex === editingHex
                        ? t('颜色未修改')
                        : t('该颜色已是其他收藏条目')
                      : t('更新收藏中的 {{editingHex}}', { editingHex })
                  }
                  className={cn(
                    'h-9 flex-1 rounded-full text-sm font-medium shadow-sm transition-transform',
                    draftAlreadySaved
                      ? 'cursor-not-allowed opacity-35'
                      : 'active:scale-[0.98]'
                  )}
                  style={{
                    backgroundColor: draftHex,
                    color: onColorFor(draftHex),
                  }}
                >
                  {t('更新收藏')}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** 操作行圆形图标按钮（强度 ± / 取色器 / 骰子 / 移除） */
function ActionIconButton({
  title,
  onClick,
  disabled,
  children,
}: {
  title: string
  onClick: () => void
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className={cn(
        'flex h-9 w-9 items-center justify-center rounded-full transition-all duration-200',
        disabled
          ? 'cursor-not-allowed opacity-35'
          : 'hover:scale-110 hover:bg-[var(--md-sys-color-surface-container-highest)] active:scale-90'
      )}
      style={{ color: 'var(--md-sys-color-on-surface)' }}
    >
      {children}
    </button>
  )
}

/** 色板圆点：漆面高光、入场 stagger、选中光环与勾选 */
function SwatchDot({
  color,
  name,
  active,
  onPick,
  delay = 0,
}: {
  color: string
  name: string
  active: boolean
  onPick: () => void
  delay?: number
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      title={name}
      aria-label={name}
      aria-pressed={active}
      className="theme-swatch-pop relative aspect-square w-full rounded-full outline-none transition-[transform,box-shadow] duration-200 ease-out hover:scale-110 active:scale-95"
      style={
        {
          '--swatch-delay': `${delay}ms`,
          background: `radial-gradient(circle at 32% 28%, rgba(255,255,255,0.36), rgba(255,255,255,0) 46%), ${color}`,
          boxShadow: active
            ? '0 0 0 2px var(--md-sys-color-surface-container), 0 0 0 4px var(--md-sys-color-primary), 0 4px 14px -4px color-mix(in srgb, var(--md-sys-color-primary) 55%, transparent)'
            : 'inset 0 0 0 1px rgba(128,128,128,0.35), 0 1px 4px rgba(0,0,0,0.18)',
        } as React.CSSProperties
      }
    >
      {active && (
        <Check
          className="theme-check-pop absolute inset-0 m-auto h-4 w-4"
          style={{ color: onColorFor(color) }}
        />
      )}
    </button>
  )
}
