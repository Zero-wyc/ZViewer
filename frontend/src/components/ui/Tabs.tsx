/**
 * 标签页与分段控制：统一「一组互斥选项」的两种形态
 *
 * - pill：页面级主标签（用户管理 / 房间 / 设置），选中项用主色容器铺底
 * - segmented：嵌在工具条里的紧凑切换（列表 / 平铺），外层带描边容器
 * 语义上都是 role="tablist"，支持左右方向键切换，避免各处自定义按钮组各写一套。
 */
import { useRef } from 'react'
import { cn } from '@/lib/utils'
import { DISABLED, FOCUS_RING, RADIUS } from './tokens'

export interface TabItem {
  value: string
  /** 文案；collapseLabelOnMobile 时在窄屏隐藏 */
  label: React.ReactNode
  icon?: React.ReactNode
  /** 无可见文案时的无障碍名（如纯图标 tab） */
  ariaLabel?: string
  disabled?: boolean
}

export interface TabsProps {
  items: TabItem[]
  value: string
  onChange: (value: string) => void
  variant?: 'pill' | 'segmented'
  /** 窄屏只留图标（AdminPage 的登录/移动端布局需要） */
  collapseLabelOnMobile?: boolean
  ariaLabel: string
  className?: string
}

export function Tabs({
  items,
  value,
  onChange,
  variant = 'pill',
  collapseLabelOnMobile = false,
  ariaLabel,
  className,
}: TabsProps) {
  const listRef = useRef<HTMLDivElement>(null)

  const move = (dir: 1 | -1) => {
    const enabled = items.filter((it) => !it.disabled)
    const index = enabled.findIndex((it) => it.value === value)
    if (index < 0) return
    const next = enabled[(index + dir + enabled.length) % enabled.length]
    if (!next) return
    onChange(next.value)
    const btn = listRef.current?.querySelector<HTMLButtonElement>(
      `[data-tab="${CSS.escape(next.value)}"]`
    )
    btn?.focus()
  }

  const isSegmented = variant === 'segmented'

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        'items-center',
        isSegmented
          ? cn(
              'inline-flex',
              // 与 Button sm / Input sm 同高（32），并排时不出现「容器比按钮高一头」
              'h-8 shrink-0 gap-0.5 border p-0.5',
              RADIUS.control,
              'border-[var(--md-sys-color-outline)]'
            )
          : // 页面级标签占满一行并居中（与改造前的按钮组一致），
            // inline-flex 会在卡片块级流里贴左，视觉上从居中变成左对齐
            'flex w-full flex-wrap justify-center gap-2',
        className
      )}
    >
      {items.map((item) => {
        const selected = item.value === value
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            data-tab={item.value}
            aria-selected={selected}
            aria-label={item.ariaLabel}
            disabled={item.disabled}
            onClick={() => onChange(item.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight') {
                e.preventDefault()
                move(1)
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault()
                move(-1)
              }
            }}
            className={cn(
              'flex items-center gap-2 text-sm font-medium transition-all',
              FOCUS_RING,
              DISABLED,
              isSegmented
                ? cn('h-full gap-1.5 px-2.5', RADIUS.inner)
                : cn(
                    'border border-[var(--md-sys-color-outline)] px-3 py-2 sm:px-4',
                    RADIUS.control
                  ),
              // 选中态：主色容器铺底；未选中 pill 用玻璃底
              selected
                ? cn(
                    'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]',
                    // 选中态描边同步主色，避免和未选中的灰描边混成一个「亮一点的按钮」
                    !isSegmented && 'border-[var(--md-sys-color-primary)]'
                  )
                : cn(
                    'text-[var(--md-sys-color-on-surface)]',
                    !isSegmented &&
                      'bg-[var(--glass-bg)] hover:bg-[var(--md-sys-color-surface-container)]'
                  )
            )}
          >
            {item.icon}
            {item.label !== undefined && item.label !== null && (
              <span
                className={
                  collapseLabelOnMobile ? 'hidden sm:inline' : undefined
                }
              >
                {item.label}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
