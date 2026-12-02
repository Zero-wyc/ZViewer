/**
 * 胶囊控件：过滤词、浮层小操作这类「短文案 + 可选图标」的可点小按钮
 *
 * 与 Tag 的分工：Tag 是只读徽章（span），Chip 是可点按钮（button）。
 * media 两档专供视频/封面上的浮层：深色背景上主色对比度不足，改用纯白与描边红。
 */
import { cn } from '@/lib/utils'
import { DISABLED, FOCUS_RING, RADIUS } from './tokens'

export type ChipTone =
  | 'surface'
  | 'primary'
  | 'danger'
  /** 深色媒体浮层：实心白底黑字 */
  | 'media'
  /** 深色媒体浮层：描边红字（取消/移除这类次操作） */
  | 'mediaOutline'

export interface ChipProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'children'
> {
  children?: React.ReactNode
  icon?: React.ReactNode
  tone?: ChipTone
  size?: 'sm' | 'md'
  selected?: boolean
  /** 仅图标时的无障碍名 */
  label?: string
}

const TONES: Record<ChipTone, string> = {
  surface:
    'border border-[var(--md-sys-color-outline)] bg-[var(--glass-bg)] text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container)]',
  primary:
    'border border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)] hover:brightness-105',
  danger:
    'border border-[var(--md-sys-color-error)] bg-[color-mix(in_srgb,var(--md-sys-color-error)_12%,transparent)] text-[var(--md-sys-color-error)] hover:bg-[color-mix(in_srgb,var(--md-sys-color-error)_20%,transparent)]',
  media: 'border border-transparent bg-white text-[#111114] hover:opacity-85',
  mediaOutline:
    'border border-white/20 text-[#ff6b6b] hover:border-white/35 hover:bg-white/10',
}

const SIZES = {
  sm: 'h-6 gap-1 px-2.5 text-[11px] font-semibold',
  md: 'h-7 gap-1.5 px-3 text-xs font-medium',
} as const

export function Chip({
  children,
  icon,
  tone = 'surface',
  size = 'md',
  selected = false,
  label,
  className,
  type = 'button',
  ...props
}: ChipProps) {
  return (
    <button
      type={type}
      aria-label={label}
      aria-pressed={props['aria-pressed'] ?? (selected ? true : undefined)}
      className={cn(
        'inline-flex shrink-0 items-center justify-center transition-all active:scale-95',
        RADIUS.pill,
        SIZES[size],
        TONES[tone],
        selected && 'ring-1 ring-[var(--md-sys-color-primary)]',
        FOCUS_RING,
        DISABLED,
        className
      )}
      {...props}
    >
      {icon}
      {children}
    </button>
  )
}
