/**
 * 弹窗统一外壳：遮罩、面板与进出动画；children 传函数时以 unfoldDone 作内容挂载闸门
 * 面板动画只动宽高，不破坏 backdrop-filter 采样；退出等收起动画结束才 onClose
 */
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { useModalDismissAnimation } from '../hooks/useModalDismissAnimation'
import { t } from '@/i18n'

/** 命令式关闭句柄：触发带退出动画的关闭 */
export interface CloudModalHandle {
  requestClose: () => void
}

export interface CloudModalProps {
  // open-prop 常驻弹窗重开时复位退出态与内容闸门
  open?: boolean
  width: string
  height: string
  zIndex?: number
  anchor?: 'center' | 'bottom'
  variant?: 'dark' | 'glass'
  corners?: 'inner' | 'flash' | false
  // 遮罩点击与 Esc 的关闭守卫，requestClose 不受限
  canClose?: boolean
  unfoldDuration?: number
  unfoldDelay?: number
  // 祖先带 transform 或 backdrop-filter 时必须 portal
  portal?: boolean
  onClose: () => void
  // 函数形式以 unfoldDone 作内容挂载闸门
  children?: ReactNode | ((unfoldDone: boolean) => ReactNode)
}

export const CloudModal = forwardRef<CloudModalHandle, CloudModalProps>(
  function CloudModal(
    {
      open = true,
      width,
      height,
      zIndex = 75,
      anchor = 'center',
      variant = 'dark',
      corners,
      canClose = true,
      unfoldDuration = 0.4,
      unfoldDelay = 0.1,
      portal = false,
      onClose,
      children,
    },
    ref
  ) {
    // 收起动画结束才 onClose；450ms 兜底 reduced-motion（见 hook）
    const { closing, requestClose, resetClose } =
      useModalDismissAnimation(onClose)
    const [unfoldDone, setUnfoldDone] = useState(false)

    // 常驻弹窗重开时复位；setTimeout(0) 规避 effect 内同步 setState
    useEffect(() => {
      if (!open) return
      const timer = window.setTimeout(() => {
        resetClose()
        setUnfoldDone(false)
      }, 0)
      return () => window.clearTimeout(timer)
    }, [open, resetClose])

    useImperativeHandle(ref, () => ({ requestClose }), [requestClose])

    useEffect(() => {
      if (!open) return
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && canClose) requestClose()
      }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    }, [open, canClose, requestClose])

    if (!open) return null

    const cornerFlash =
      corners === undefined
        ? variant === 'glass'
          ? 'flash'
          : 'inner'
        : corners

    // CSS 变量不在 CSSProperties 键集内，整体断言注入
    const panelStyle = {
      ...(anchor === 'bottom'
        ? {
            left: '50%',
            bottom: 124,
            transform: 'translateX(-50%)',
          }
        : {
            left: '50%',
            top: '50%',
            transform: 'translate(-50%, -50%)',
          }),
      zIndex,
      width,
      height,
      '--add-panel-w': width,
      '--add-panel-h': height,
      animation: closing
        ? 'cloud-add-out 0.4s forwards'
        : `cloud-add-in ${unfoldDuration}s ${unfoldDelay}s both`,
      ...(variant === 'dark'
        ? {
            backgroundColor: 'rgba(8, 8, 8, 0.86)',
            backdropFilter: 'blur(28px)',
            WebkitBackdropFilter: 'blur(28px)',
            border: '0.5px solid rgba(255, 255, 255, 0.12)',
            boxShadow: '0 24px 80px rgba(0, 0, 0, 0.6)',
          }
        : {}),
    } as unknown as React.CSSProperties

    const panel = (
      <>
        {/* 遮罩独立兄弟层、无 backdrop-filter 后代，opacity 动画安全 */}
        <button
          type="button"
          aria-label={t('关闭')}
          className={cn(
            'fixed inset-0 cursor-default bg-black/40',
            closing ? 'lt-modal-dim-out' : 'lt-modal-dim-in'
          )}
          style={{ zIndex: zIndex - 1 }}
          onClick={() => {
            if (canClose) requestClose()
          }}
        />
        {/* 面板动画只动宽高，自身 backdrop-filter 采样不受 Backdrop Root 影响 */}
        <div
          className={cn(
            'fixed flex flex-col',
            variant === 'dark' && 'overflow-hidden',
            variant === 'glass' && 'glass-card',
            closing && 'pointer-events-none'
          )}
          style={panelStyle}
          onAnimationEnd={(e) => {
            // 子元素动画 end 会冒泡，只认面板自身
            if (e.target !== e.currentTarget) return
            if (e.animationName === 'cloud-add-in') {
              setUnfoldDone(true)
            } else if (e.animationName === 'cloud-add-out') {
              onClose()
            }
          }}
        >
          {cornerFlash === 'inner' && (
            <>
              
              <span
                aria-hidden="true"
                className="absolute left-2 top-2 z-[2] h-2 w-2 bg-white"
              />
              <span
                aria-hidden="true"
                className="absolute right-2 top-2 z-[2] h-2 w-2 bg-white"
              />
              <span
                aria-hidden="true"
                className="absolute bottom-2 left-2 z-[2] h-2 w-2 bg-white"
              />
              <span
                aria-hidden="true"
                className="absolute bottom-2 right-2 z-[2] h-2 w-2 bg-white"
              />
            </>
          )}
          {cornerFlash === 'flash' && (
            <>
              {/* 闪烁方块置于内容裁剪层之外，避免被 glass 面板裁掉 */}
              {(
                [
                  '-left-1 -top-1',
                  '-right-1 -top-1',
                  '-bottom-1 -left-1',
                  '-bottom-1 -right-1',
                ] as const
              ).map((pos) => (
                <span
                  key={pos}
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute z-[3] h-[9px] w-[9px]',
                    pos
                  )}
                  style={{
                    backgroundColor:
                      'color-mix(in srgb, var(--md-sys-color-on-surface) 85%, transparent)',
                    animation: closing
                      ? 'lt-modal-dim-out 0.3s forwards'
                      : 'cloud-add-flash 0.4s both',
                  }}
                />
              ))}
            </>
          )}
          {typeof children === 'function' ? children(unfoldDone) : children}
        </div>
      </>
    )

    return portal ? createPortal(panel, document.body) : panel
  }
)
