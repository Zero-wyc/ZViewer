import type { ReactNode } from 'react'
import { LayoutGrid, List } from 'lucide-react'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'
import type { ViewMode } from './types'

/** 列表 / 卡片视图切换。外观共用，两个区块各自记状态。 */
export function ViewModeToggle({
  value,
  onChange,
}: {
  value: ViewMode
  onChange: (value: ViewMode) => void
}) {
  const options: { value: ViewMode; label: string; icon: ReactNode }[] = [
    { value: 'list', label: t('列表视图'), icon: <List className="h-4 w-4" /> },
    {
      value: 'card',
      label: t('卡片视图'),
      icon: <LayoutGrid className="h-4 w-4" />,
    },
  ]
  return (
    <div
      className="flex items-center gap-0.5 rounded-full border border-[var(--md-sys-color-outline-variant)] p-0.5"
      role="group"
      aria-label={t('视图模式')}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.label}
          aria-label={option.label}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            'rounded-full p-1.5 transition-colors',
            value === option.value
              ? 'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]'
              : 'text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]'
          )}
        >
          {option.icon}
        </button>
      ))}
    </div>
  )
}
