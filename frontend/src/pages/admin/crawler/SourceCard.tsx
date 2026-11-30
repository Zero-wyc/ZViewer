import { Button } from '@/components/ui/Button'
import { Tag } from '@/components/ui/Tag'
import { Text, Title } from '@/components/ui/Typography'
import { t } from '@/i18n'
import { AvailabilityTag } from './availabilityTag'
import type { AvailabilityItem } from './types'

/** 内置库来源的卡片形态。 */
export function SourceCard({
  sourceName,
  libraryName,
  description,
  imported,
  busy,
  status,
  onImport,
}: {
  sourceName: string
  libraryName: string
  description: string
  imported: boolean
  busy: boolean
  status?: AvailabilityItem
  onImport: () => void
}) {
  return (
    <div
      className="flex flex-col gap-2 rounded-[var(--md-sys-shape-corner)] border p-3"
      style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
    >
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <Title level={5} className="m-0 truncate text-sm">
          {sourceName}
        </Title>
        <Tag tinted>{libraryName}</Tag>
        {imported && <Tag color="success">{t('已导入')}</Tag>}
        <AvailabilityTag item={status} />
      </div>
      <Text
        type="secondary"
        className="line-clamp-2 block text-xs"
        title={description}
      >
        {description}
      </Text>
      {!imported ? (
        <Button size="sm" loading={busy} onClick={onImport} className="mt-auto">
          {t('导入')}
        </Button>
      ) : null}
    </div>
  )
}
