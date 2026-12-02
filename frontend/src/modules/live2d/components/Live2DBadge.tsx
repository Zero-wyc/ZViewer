import type { CSSProperties, ReactNode } from 'react'
import { cn } from '@/lib/utils'

// 压在视频/网页上的成员标签，自带底色保证浅色画面下可读

export interface Live2DBadgeProps {
  children: ReactNode
  /** 说话中：加深底色 + 白描边，视频背景上保持可读 */
  speaking?: boolean
  /** 警告语气：用更实的底色区分，不用 error 色（深色视频上更糊） */
  alert?: boolean
  title?: string
  className?: string
  style?: CSSProperties
}

export function Live2DBadge({
  children,
  speaking = false,
  alert = false,
  title,
  className,
  style,
}: Live2DBadgeProps) {
  return (
    <span
      title={title}
      className={cn('inline-flex items-center gap-[3px]', className)}
      style={{
        padding: '1px 6px',
        borderRadius: 6,
        background: speaking
          ? 'rgba(0,0,0,0.62)'
          : alert
            ? 'rgba(0,0,0,0.55)'
            : 'rgba(0,0,0,0.35)',
        boxShadow: speaking ? '0 0 0 1px rgba(255,255,255,0.7)' : undefined,
        transition: 'background 140ms ease, box-shadow 140ms ease',
        color: alert ? 'rgba(255,255,255,0.9)' : '#fff',
        fontSize: 10,
        lineHeight: 1.5,
        ...style,
      }}
    >
      {speaking && (
        <span
          className="animate-pulse"
          style={{
            width: 4,
            height: 4,
            borderRadius: 2,
            background: '#fff',
            flexShrink: 0,
          }}
        />
      )}
      {children}
    </span>
  )
}
