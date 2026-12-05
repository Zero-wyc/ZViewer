import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
} from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

export interface DropdownOption {
  label: string
  value: string | number
  /** 禁用该项：不可选择，显示为灰色 */
  disabled?: boolean
}

export interface DropdownProps {
  label?: string
  error?: string
  options: DropdownOption[]
  value?: string | number
  placeholder?: string
  disabled?: boolean
  className?: string
  onChange?: (value: string) => void
}

export function Dropdown({
  label,
  error,
  options,
  value,
  placeholder = t('请选择'),
  disabled = false,
  className,
  onChange,
}: DropdownProps) {
  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const [position, setPosition] = useState<{
    top: number
    left: number
    width: number
    placement: 'bottom' | 'top'
    maxHeight: number
  } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  // 上次实测菜单高度，用于抑制重复定位
  const lastMeasuredHeightRef = useRef<number | null>(null)

  const selectedLabel = useMemo(() => {
    const found = options.find((opt) => String(opt.value) === String(value))
    return found ? t(found.label) : placeholder
  }, [options, value, placeholder])

  // 按触发按钮位置和上下空间选展开方向并限制最大高度
  // 菜单渲染前 actualMenuHeight 为 null，按估算高度计算
  const computePosition = useCallback(
    (actualMenuHeight?: number) => {
      if (!triggerRef.current) return
      const rect = triggerRef.current.getBoundingClientRect()
      const viewportHeight = window.innerHeight
      const margin = 6
      const spaceBelow = viewportHeight - rect.bottom - margin
      const spaceAbove = rect.top - margin

      // 估算高度：每项 40px + 容器 12px，上限 288px
      const naturalHeight = Math.min(options.length * 40 + 12, 288)
      const menuHeight = actualMenuHeight ?? naturalHeight

      let top: number
      let placement: 'bottom' | 'top'
      let maxHeight: number

      if (spaceBelow >= menuHeight) {
        top = rect.bottom + margin
        placement = 'bottom'
        maxHeight = 288
      } else if (spaceAbove >= menuHeight) {
        top = rect.top - menuHeight - margin
        placement = 'top'
        maxHeight = 288
      } else {
        if (spaceBelow >= spaceAbove) {
          top = rect.bottom + margin
          placement = 'bottom'
          maxHeight = Math.max(spaceBelow, 120)
        } else {
          top = Math.max(margin, rect.top - spaceAbove)
          placement = 'top'
          maxHeight = Math.max(spaceAbove, 120)
        }
      }

      setPosition({
        top,
        left: rect.left,
        width: rect.width,
        placement,
        maxHeight,
      })
    },
    [options.length]
  )

  const closeMenu = useCallback(() => {
    if (!open) return
    setClosing(true)
    setTimeout(() => {
      setOpen(false)
      setClosing(false)
      setPosition(null)
      lastMeasuredHeightRef.current = null
    }, 160)
  }, [open])

  useEffect(() => {
    if (!open) return
    computePosition()
    const handler = () => {
      lastMeasuredHeightRef.current = null
      computePosition()
    }
    window.addEventListener('resize', handler)
    window.addEventListener('scroll', handler, true)
    return () => {
      window.removeEventListener('resize', handler)
      window.removeEventListener('scroll', handler, true)
    }
  }, [open, computePosition])

  // 渲染后用实测高度修正位置，绘制前同步执行避免闪烁
  // 仅实测高度变化超过 4px 才重算，避免循环
  useLayoutEffect(() => {
    if (!open || !menuRef.current || !position) return
    // 取 offsetHeight：max-height 截断时 scrollHeight 仍是完整内容高度，向上展开会多抬一截
    // getBoundingClientRect().height 含入场动画 scale，量到的是缩放后高度
    const actualHeight = menuRef.current.offsetHeight
    if (
      lastMeasuredHeightRef.current === null ||
      Math.abs(actualHeight - lastMeasuredHeightRef.current) > 4
    ) {
      lastMeasuredHeightRef.current = actualHeight
      computePosition(actualHeight)
    }
  }, [open, position, computePosition])

  useEffect(() => {
    if (!open) return
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return
      }
      closeMenu()
    }
    window.addEventListener('mousedown', handleClick)
    return () => window.removeEventListener('mousedown', handleClick)
  }, [open, closeMenu])

  const handleSelect = (opt: DropdownOption) => {
    onChange?.(String(opt.value))
    closeMenu()
  }

  return (
    <div className={cn('w-full text-left', className)}>
      {label && (
        <label className="mb-1.5 block text-sm font-medium text-[var(--md-sys-color-on-surface-variant)]">
          {label}
        </label>
      )}
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          if (open) {
            closeMenu()
          } else {
            setOpen(true)
            setClosing(false)
          }
        }}
        className={cn(
          'zen-input-glow w-full flex items-center justify-between gap-2 rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline)] bg-[var(--md-sys-color-surface-container-high)] px-3 py-2 text-sm text-[var(--md-sys-color-on-surface)] focus:border-[var(--md-sys-color-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--md-sys-color-primary)] disabled:cursor-not-allowed disabled:bg-[var(--md-sys-color-surface-container)] disabled:opacity-60',
          'transition-all duration-200',
          'hover:border-[var(--md-sys-color-primary)] hover:shadow-sm',
          error &&
            'border-[var(--md-sys-color-error)] focus:border-[var(--md-sys-color-error)] focus:ring-[var(--md-sys-color-error)]'
        )}
      >
        <span className="truncate">{selectedLabel}</span>
        <ChevronDown
          className={cn(
            'h-4 w-4 shrink-0 text-[var(--md-sys-color-on-surface-variant)] transition-transform duration-200',
            open && !closing && 'rotate-180'
          )}
        />
      </button>
      {error && (
        <p className="mt-1 text-xs text-[var(--md-sys-color-error)]">{error}</p>
      )}

      {open &&
        position &&
        createPortal(
          <div
            ref={menuRef}
            className={cn(
              'glass-strong fixed overflow-auto rounded-[var(--md-sys-shape-corner)] p-1.5 shadow-lg',
              closing ? 'zen-dropdown-exit' : 'zen-dropdown-enter'
            )}
            style={{
              top: `${position.top}px`,
              left: `${position.left}px`,
              width: `${position.width}px`,
              maxHeight: `${position.maxHeight}px`,
              // 弹出菜单统一层级 150：高于评论面板 z-130，低于模态 z-999
              zIndex: 150,
              transformOrigin:
                position.placement === 'top' ? 'bottom center' : 'top center',
              boxShadow:
                '0 8px 24px -8px color-mix(in srgb, var(--md-sys-color-primary) 25%, transparent)',
            }}
          >
            {options.map((opt) => {
              const active = String(opt.value) === String(value)
              const optDisabled = opt.disabled === true
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={optDisabled}
                  onClick={() => {
                    if (optDisabled) return
                    handleSelect(opt)
                  }}
                  className={cn(
                    'zen-dropdown-item flex w-full items-center justify-between gap-2 rounded-[var(--md-sys-shape-corner)] px-3 py-2 text-left text-sm transition-all',
                    optDisabled
                      ? 'cursor-not-allowed text-[var(--md-sys-color-on-surface)] opacity-40'
                      : active
                        ? 'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]'
                        : 'text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                  )}
                  style={{ '--item-delay': '0ms' } as React.CSSProperties}
                >
                  <span className="truncate">{t(opt.label)}</span>
                  {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                </button>
              )
            })}
          </div>,
          document.body
        )}
    </div>
  )
}
