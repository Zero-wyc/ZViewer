import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

export interface LoadingLineProps {
  /** 加载文案，默认「加载中…」 */
  text?: React.ReactNode
  /** 外层容器类名（默认 h-20 垂直居中，可覆盖） */
  className?: string
  spinnerClassName?: string
}

/** 行内加载占位：旋转图标 + 文案；更重的场景用 ui/Spinner */
export function LoadingLine({
  text = t('加载中…'),
  className,
  spinnerClassName,
}: LoadingLineProps) {
  return (
    <div
      className={cn(
        'flex h-20 items-center justify-center gap-2 text-xs text-[var(--md-sys-color-on-surface-variant)]',
        className
      )}
    >
      <Loader2
        className={cn('h-4 w-4 shrink-0 animate-spin', spinnerClassName)}
      />
      {text}
    </div>
  )
}
