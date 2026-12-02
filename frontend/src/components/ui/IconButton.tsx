/**
 * 图标按钮：统一「只有图标、没有文字」的按钮盒与反馈
 *
 * 尺寸与字形由 tokens 的刻度决定，字形大小通过 .zen-icon-btn 注入的 CSS 变量控制，
 * 调用方只传图标本身，不再各自写 `flex h-8 w-8 items-center justify-center`。
 * label 必填并落到 aria-label，避免只有图标时读屏无内容。
 */
import { forwardRef } from 'react'
import { cn } from '@/lib/utils'
import {
  DISABLED,
  FOCUS_RING,
  ICON_BUTTON_SIZE,
  ICON_TONE,
  ICON_VARIANT,
  RADIUS,
  type IconButtonSize,
  type IconTone,
  type IconVariant,
} from './tokens'

export interface IconButtonProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'aria-label'
> {
  /** 图标节点（lucide 图标或本地 svg），尺寸由按钮统一决定 */
  icon: React.ReactNode
  /** 无障碍名，也是默认 tooltip 文案 */
  label: string
  size?: IconButtonSize
  variant?: IconVariant
  tone?: IconTone
  shape?: 'square' | 'circle'
  /** 选中/开启态：muted 自动提升为 default，并补 aria-pressed */
  active?: boolean
  /** 单独指定 tooltip；不传则用 label */
  tooltip?: string
  /** 右上角角标（未读数、队列数）；由调用方决定是否显示 */
  badge?: React.ReactNode
  /**
   * 覆盖字形尺寸（如 "16px"）：只给「点击区要大、图标要小」的场景用，
   * 其余情况由 size 刻度决定，避免又回到逐个写图标尺寸
   */
  glyph?: string
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    {
      icon,
      label,
      size = 'md',
      variant = 'plain',
      tone = 'default',
      shape = 'square',
      active = false,
      tooltip,
      badge,
      glyph,
      className,
      style,
      type = 'button',
      ...props
    },
    ref
  ) {
    const resolvedTone: IconTone = active && tone === 'muted' ? 'default' : tone

    return (
      <button
        ref={ref}
        type={type}
        aria-label={label}
        title={tooltip ?? label}
        aria-pressed={props['aria-pressed'] ?? (active ? true : undefined)}
        style={{
          ...(glyph
            ? ({ '--zen-icon-glyph': glyph } as React.CSSProperties)
            : null),
          ...style,
        }}
        className={cn(
          'zen-icon-btn relative inline-flex shrink-0 items-center justify-center',
          shape === 'circle' ? RADIUS.pill : RADIUS.control,
          ICON_BUTTON_SIZE[size],
          ICON_VARIANT[variant],
          ICON_TONE[resolvedTone],
          FOCUS_RING,
          DISABLED,
          className
        )}
        {...props}
      >
        {icon}
        {badge !== undefined && badge !== null && (
          <span
            className="pointer-events-none absolute right-0.5 top-0.5 min-w-[14px] rounded-full px-0.5 text-center text-[9px] font-bold leading-[14px]"
            style={{
              backgroundColor: 'var(--md-sys-color-on-surface)',
              color: 'var(--md-sys-color-surface)',
            }}
          >
            {badge}
          </span>
        )}
      </button>
    )
  }
)

IconButton.displayName = 'IconButton'
