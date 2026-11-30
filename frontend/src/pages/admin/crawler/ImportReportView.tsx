import { AlertTriangle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'
import type { ImportReport } from './types'

export function ImportReportView({ report }: { report: ImportReport }) {
  const items = report.items ?? []
  const problems = items.filter((item) => item.action === 'failed')
  const warnings = report.warnings ?? []
  return (
    <div
      className="mt-4 rounded-[var(--md-sys-shape-corner)] border p-3"
      style={{
        borderColor: problems.length
          ? 'var(--md-sys-color-error)'
          : 'var(--md-sys-color-outline-variant)',
        backgroundColor: 'var(--glass-bg)',
      }}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        <span className="font-medium">
          {report.dryRun ? t('预检结果') : t('导入结果')}
        </span>
        <span className="text-[var(--md-sys-color-on-surface-variant)]">
          {t(
            '共 {{total}} 条：新增 {{imported}}，更新 {{updated}}，失败 {{failed}}',
            {
              total: report.total,
              imported: report.imported,
              updated: report.updated,
              failed: report.failed,
            }
          )}
        </span>
        {report.dryRun && problems.length === 0 && (
          <span style={{ color: 'var(--md-sys-color-primary)' }}>
            {t('可以直接导入')}
          </span>
        )}
      </div>

      {report.backupFile && (
        <div className="mt-1 break-all text-xs text-[var(--md-sys-color-on-surface-variant)]">
          {t('替换前已备份到 {{path}}', { path: report.backupFile })}
        </div>
      )}

      {warnings.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1">
          {warnings.map((warning) => (
            <li
              key={warning}
              className="flex items-start gap-1.5 text-xs"
              style={{ color: 'var(--md-sys-color-tertiary)' }}
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{warning}</span>
            </li>
          ))}
        </ul>
      )}

      {items.length > 0 && (
        <div className="mt-2 max-h-56 overflow-y-auto">
          <ul className="flex flex-col gap-1">
            {items.map((item, index) => (
              <li key={`${item.name}-${index}`} className="text-xs">
                <span
                  className={cn(
                    'mr-1.5 inline-block rounded px-1.5 py-0.5 text-[11px]',
                    item.action === 'failed'
                      ? 'text-[var(--md-sys-color-on-error-container)]'
                      : 'text-[var(--md-sys-color-on-secondary-container)]'
                  )}
                  style={{
                    backgroundColor:
                      item.action === 'failed'
                        ? 'var(--md-sys-color-error-container)'
                        : 'var(--md-sys-color-secondary-container)',
                  }}
                >
                  {item.action === 'create'
                    ? t('新增')
                    : item.action === 'update'
                      ? t('更新')
                      : t('失败')}
                </span>
                <span className="font-medium">
                  {item.name || t('未命名规则')}
                </span>
                {item.error && (
                  <span style={{ color: 'var(--md-sys-color-error)' }}>
                    {' · '}
                    {item.error}
                  </span>
                )}
                {(item.warnings ?? []).map((warning) => (
                  <div
                    key={warning}
                    className="ml-1 mt-0.5 flex items-start gap-1 text-[11px]"
                    style={{ color: 'var(--md-sys-color-tertiary)' }}
                  >
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>{warning}</span>
                  </div>
                ))}
                {(item.notes ?? []).map((note) => (
                  <div
                    key={note}
                    className="ml-1 mt-0.5 text-[11px] text-[var(--md-sys-color-on-surface-variant)]"
                  >
                    {note}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
