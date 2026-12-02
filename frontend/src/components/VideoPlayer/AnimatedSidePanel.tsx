import { type CSSProperties, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * 动画侧面板：副面板 absolute 定位，不占 flex 空间，主面板与控制栏进度条不跳动
 * 动画只用 transform + opacity，children 与动画逻辑解耦
 * 收起时 opacity:0 且 visibility:hidden，展开时立即可见并渐显
 */

export interface AnimatedSidePanelProps {
  /** 是否展开 */
  open: boolean
  /** 副面板内容宽度（固定值，不参与动画） */
  width: number
  /** 距主面板的间距 */
  gap?: number
  /** 主面板宽度（用于定位副面板在主面板左侧） */
  mainPanelWidth: number
  /** 最大高度 */
  maxHeight?: number
  /**
   * 拉伸到与主面板同高：外层 inset-y-0 贴合上下边缘，内容超出时内部滚动
   * 启用后 maxHeight 不再作用于外层
   */
  stretchHeight?: boolean
  /** 内容 */
  children: ReactNode
  /** 额外类名（应用到内容容器） */
  className?: string
  /** 额外样式 */
  style?: CSSProperties
}

const ENTER_DURATION = 220 // ms
const EXIT_DURATION = 180 // ms

export function AnimatedSidePanel({
  open,
  width,
  gap = 8,
  mainPanelWidth,
  maxHeight = 460,
  stretchHeight = false,
  children,
  className,
  style,
}: AnimatedSidePanelProps) {
  // 副面板右边缘距外层容器右边的距离 = 主面板宽度 + 间距
  const rightOffset = mainPanelWidth + gap

  return (
    <div
      className={cn(
        'glass-strong absolute overflow-hidden rounded-xl border border-[var(--glass-border)] shadow-lg',
        stretchHeight ? 'inset-y-0' : 'bottom-0'
      )}
      style={{
        right: rightOffset,
        width,
        maxHeight: stretchHeight ? undefined : maxHeight,
        transform: open ? 'translateX(0)' : `translateX(${width + gap}px)`,
        opacity: open ? 1 : 0,
        visibility: open ? 'visible' : 'hidden',
        // visibility 延迟切换：展开立即可见，收起等 opacity 动画结束再隐藏
        transition: open
          ? `transform ${ENTER_DURATION}ms var(--ease-out-expo), opacity ${ENTER_DURATION}ms var(--ease-out-expo), visibility 0s`
          : `transform ${EXIT_DURATION}ms var(--ease-in-expo), opacity ${EXIT_DURATION}ms var(--ease-in-expo), visibility 0s ${EXIT_DURATION}ms`,
        pointerEvents: open ? 'auto' : 'none',
        willChange: 'transform, opacity',
        boxShadow:
          '0 8px 24px -8px color-mix(in srgb, var(--md-sys-color-shadow) 40%, transparent)',
        ...style,
      }}
    >
      <div
        className={cn(
          'relative overflow-y-auto p-3',
          stretchHeight && 'zen-scroll h-full',
          className
        )}
        style={
          stretchHeight ? { width, maxHeight: '100%' } : { width, maxHeight }
        }
      >
        {children}
      </div>
    </div>
  )
}
