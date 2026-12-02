import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { usePortalHost } from '@/lib/portal-host'

const ANIMATION_DURATION = 220

export interface ModalShellProps {
  open: boolean
  onClose: () => void
  /** 垂直对齐：center 居中（默认）；top 距顶 80px */
  align?: 'center' | 'top'
  /** 遮罩浓度：normal 40%（默认）；light 20% */
  backdrop?: 'normal' | 'light'
  /** 进出场动画（zen-modal-*），可关闭 */
  animate?: boolean
  /** ESC 关闭，默认开启 */
  closeOnEsc?: boolean
  /** 打开期间锁定 body 滚动，默认开启 */
  lockBodyScroll?: boolean
  /** 最外层容器附加类名 */
  outerClassName?: string
  /** 面板容器附加类名 */
  className?: string
  /** 面板容器内联样式 */
  style?: React.CSSProperties
  /**
   * 挂载容器，默认 document.body。
   * 原生全屏只渲染 fullscreenElement 子树，此时需指向该元素。
   */
  container?: HTMLElement | null
  children?: React.ReactNode
}

/**
 * 弹窗外壳原语：Portal + 遮罩 + 玻璃面板 + 进出场动画、ESC、滚动锁。
 * ui/Modal 与工具型 Popup 共用。
 */
export function ModalShell({
  open,
  onClose,
  align = 'center',
  backdrop = 'normal',
  animate = true,
  closeOnEsc = true,
  lockBodyScroll = true,
  outerClassName,
  className,
  style,
  container,
  children,
}: ModalShellProps) {
  const [visible, setVisible] = useState(open)
  const [exiting, setExiting] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevOpenRef = useRef(open)
  // 原生全屏时 body 级 portal 不可见，自动挂进 fullscreen 元素
  const autoHost = usePortalHost()

  // 受控 open 同步 visible/exiting 动画态；React Compiler 对动画时序误报，此处豁免
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setVisible(true)
      setExiting(false)
    } else if (!open && prevOpenRef.current) {
      if (animate) {
        setExiting(true)
        closeTimerRef.current = setTimeout(() => {
          setVisible(false)
          setExiting(false)
        }, ANIMATION_DURATION)
      } else {
        setVisible(false)
      }
    }
    prevOpenRef.current = open

    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
      }
    }
  }, [open, animate])
  /* eslint-enable react-hooks/set-state-in-effect */

  // 打开期间锁定 body 滚动
  useEffect(() => {
    if (!visible || !lockBodyScroll) return
    const prevOverflow = document.body.style.overflow
    const prevPaddingRight = document.body.style.paddingRight
    document.body.style.overflow = 'hidden'
    // 补偿滚动条消失后的宽度跳变
    const scrollbarWidth =
      window.innerWidth - document.documentElement.clientWidth
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`
    }
    return () => {
      document.body.style.overflow = prevOverflow
      document.body.style.paddingRight = prevPaddingRight
    }
  }, [visible, lockBodyScroll])

  useEffect(() => {
    if (!visible || !closeOnEsc) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [visible, closeOnEsc, onClose])

  if (!visible) return null

  return createPortal(
    <div
      className={cn(
        'fixed inset-0 flex justify-center',
        align === 'top' ? 'items-start px-4' : 'items-center p-4',
        outerClassName
      )}
      style={{
        zIndex: 999,
        transform: 'translateZ(0)',
        // 显式 pointerEvents: auto，挂载容器为 none 时弹窗才点得到
        pointerEvents: 'auto',
        ...(align === 'top' ? { paddingTop: '80px' } : {}),
      }}
      // 阻止滚轮冒泡到 document
      onWheel={(e) => e.stopPropagation()}
    >
      <div
        className={cn(
          'absolute inset-0',
          backdrop === 'light' ? 'bg-black/20' : 'bg-black/40',
          animate
            ? exiting
              ? 'zen-modal-backdrop-exit'
              : 'zen-modal-backdrop-enter'
            : undefined
        )}
        style={{
          // 蒙层模糊度取 glass-blur 的 40%
          backdropFilter: 'blur(var(--glass-blur-mask))',
          WebkitBackdropFilter: 'blur(var(--glass-blur-mask))',
        }}
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={cn(
          'glass-strong relative z-10 overflow-hidden rounded-[var(--md-sys-shape-corner)] shadow-lg',
          animate &&
            (exiting ? 'zen-modal-content-exit' : 'zen-modal-content-enter'),
          className
        )}
        style={{
          boxShadow:
            '0 8px 24px -8px color-mix(in srgb, var(--md-sys-color-primary) 25%, transparent)',
          ...style,
        }}
      >
        {children}
      </div>
    </div>,
    container ?? autoHost ?? document.body
  )
}
