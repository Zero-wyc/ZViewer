import { Tag } from '@/components/ui/Tag'
import { t } from '@/i18n'
import type { AvailabilityItem } from './types'

/** 可用性徽标；失败原因放在 title 上，悬停可见 */
export function AvailabilityTag({ item }: { item?: AvailabilityItem }) {
  if (!item) return null
  if (item.ok) {
    return item.error ? (
      <Tag tinted>{t('已停用')}</Tag>
    ) : (
      <Tag tinted color="success">
        {t('可用')}
      </Tag>
    )
  }
  return (
    <Tag tinted color="danger" title={item.error}>
      {t('不可用')}
    </Tag>
  )
}
