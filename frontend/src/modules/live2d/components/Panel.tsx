import { cn } from '@/lib/utils'
import './panel.css'

// 分组卡片底：用 on-surface 透明度随主题保持层级差

export interface PanelProps {
  title?: React.ReactNode
  /** 标题右侧的操作按钮（上传、导入等），自动靠右 */
  action?: React.ReactNode
  children: React.ReactNode
  className?: string
}

export function Panel({ title, action, children, className }: PanelProps) {
  const hasHeader = Boolean(title || action)
  return (
    <section
      className={cn(
        'l2d-panel rounded-[var(--md-sys-shape-corner)] p-3',
        className
      )}
    >
      {hasHeader && (
        <header className="mb-3 flex min-h-6 items-center gap-2">
          {title && (
            <h4 className="text-xs font-medium text-[var(--md-sys-color-on-surface)]">
              {title}
            </h4>
          )}
          {action && (
            <div className="ml-auto flex items-center gap-1.5">{action}</div>
          )}
        </header>
      )}
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  )
}
