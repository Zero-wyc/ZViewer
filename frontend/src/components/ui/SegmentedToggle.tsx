import { useRef, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

export interface SegmentedToggleOption {
  value: string
  label: string
}

export interface SegmentedToggleProps {
  options: SegmentedToggleOption[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  className?: string
}

export function SegmentedToggle({
  options,
  value,
  onChange,
  disabled = false,
  className,
}: SegmentedToggleProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [indicatorStyle, setIndicatorStyle] = useState<{
    left: number
    width: number
  }>({
    left: 0,
    width: 0,
  })

  // 用选项内容签名做依赖：调用方常传数组字面量，引用每次都变
  const signature = options
    .map((o) => `${o.value}\u0000${o.label}`)
    .join('\u0001')

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const activeIndex = options.findIndex((o) => o.value === value)
    if (activeIndex < 0) return
    const buttons = container.querySelectorAll('button[data-segment]')
    const activeBtn = buttons[activeIndex] as HTMLElement | undefined
    if (!activeBtn) return

    const measure = () => {
      const left = activeBtn.offsetLeft
      const width = activeBtn.offsetWidth
      // 只在位置真变了才 setState
      // 调用方常传字面量数组，effect 每渲染必跑，不比较值会触发无限渲染
      setIndicatorStyle((prev) =>
        prev.left === left && prev.width === width ? prev : { left, width }
      )
    }

    measure()

    // 监听每个分段的实际尺寸：切语言、字体加载、容器压缩都会改宽度，但依赖不变
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    buttons.forEach((btn) => observer.observe(btn))
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 用内容签名代替 options 引用
  }, [value, signature])

  return (
    <div
      ref={containerRef}
      className={cn(
        'glass-strong relative flex items-center gap-1 rounded-full p-1 shadow-lg',
        'border border-[var(--md-sys-color-outline)] ring-1 ring-[var(--md-sys-color-outline-variant)]/40',
        disabled && 'pointer-events-none opacity-50',
        className
      )}
      role="group"
      aria-disabled={disabled}
    >
      {/* 滑动指示器（带光晕） */}
      <div
        className="absolute top-1 bottom-1 rounded-full transition-all duration-300 ease-[cubic-bezier(0.2,0,0,1)] shadow-md ring-1 ring-[var(--md-sys-color-outline-variant)]"
        style={{
          left: indicatorStyle.left,
          width: indicatorStyle.width,
          backgroundColor: 'var(--md-sys-color-primary)',
          boxShadow:
            '0 2px 8px -1px color-mix(in srgb, var(--md-sys-color-primary) 40%, transparent), 0 0 12px color-mix(in srgb, var(--md-sys-color-primary) 30%, transparent)',
        }}
      />

      {options.map((option) => {
        const isActive = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            data-segment={option.value}
            onClick={() => onChange(option.value)}
            disabled={disabled || isActive}
            aria-pressed={isActive}
            className={cn(
              'relative z-10 rounded-full px-4 py-1.5 text-xs font-medium transition-all duration-300',
              isActive
                ? 'text-[var(--md-sys-color-on-primary)]'
                : 'text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container-high)]/50 hover:scale-105'
            )}
          >
            {t(option.label)}
          </button>
        )
      })}
    </div>
  )
}
