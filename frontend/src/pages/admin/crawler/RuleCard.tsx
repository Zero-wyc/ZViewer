import { Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Switch } from '@/components/ui/Switch'
import { Tag } from '@/components/ui/Tag'
import { Text, Title } from '@/components/ui/Typography'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'
import { AvailabilityTag } from './availabilityTag'
import type { AvailabilityItem, CrawlerRuleRow } from './types'

/** 站点规则的卡片形态：一屏多扫几行，选中/启停/删除仍与列表形态一致。 */
export function RuleCard({
  rule,
  selected,
  status,
  onSelect,
  onToggleEnabled,
  onDelete,
}: {
  rule: CrawlerRuleRow
  selected: boolean
  status?: AvailabilityItem
  onSelect: (checked: boolean) => void
  onToggleEnabled: (enabled: boolean) => void
  onDelete: () => void
}) {
  return (
    <div
      data-rule-id={rule.id}
      className={cn(
        'flex flex-col gap-2 rounded-[var(--md-sys-shape-corner)] border p-3',
        selected && 'bg-[var(--md-sys-color-primary-container)]'
      )}
      style={{
        borderColor: selected
          ? 'var(--md-sys-color-primary)'
          : 'var(--md-sys-color-outline-variant)',
      }}
    >
      <div className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--md-sys-color-primary)]"
          aria-label={t('选择该规则')}
          checked={selected}
          onChange={(event) => onSelect(event.target.checked)}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <Title level={5} className="m-0 truncate text-sm">
              {rule.name}
            </Title>
            {rule.visibility === 'root' && (
              <Tag color="warning" tinted>
                {t('仅管理员')}
              </Tag>
            )}
            <Tag tinted>{t('v{{version}}', { version: rule.version })}</Tag>
            <AvailabilityTag item={status} />
          </div>
          <Text
            type="secondary"
            className="mt-0.5 block truncate text-xs"
            title={rule.site}
          >
            {rule.site}
          </Text>
        </div>
      </div>
      <Text type="secondary" className="block text-xs">
        {t('搜索 {{count}} 次', { count: rule.stats?.searches ?? 0 })}
      </Text>
      {rule.stats?.last_error && (
        <Text
          className="line-clamp-2 block text-xs"
          style={{ color: 'var(--md-sys-color-error)' }}
          title={rule.stats.last_error}
        >
          {t('最近错误：{{error}}', { error: rule.stats.last_error })}
        </Text>
      )}
      <div
        className="mt-auto flex items-center justify-between gap-2 border-t pt-2"
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
      >
        <Switch
          checked={rule.enabled}
          onChange={(event) => onToggleEnabled(event.target.checked)}
          aria-label={t('启用该规则')}
        />
        <Button
          size="sm"
          variant="ghost"
          icon={<Trash2 className="h-4 w-4" />}
          onClick={onDelete}
          title={t('删除')}
        />
      </div>
    </div>
  )
}
