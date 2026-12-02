import { i18next, t } from '@/i18n'
/**
 * 格式化创建时间：<24h 用相对时间，≥24h 用本地时间
 * @param iso ISO 时间字符串
 */
export function formatRecentTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime()
  if (diffMs >= 24 * 60 * 60 * 1000) {
    return new Date(iso).toLocaleString(i18next.language)
  }
  const totalMinutes = Math.floor(diffMs / 60000)
  if (totalMinutes < 1) return t('刚刚')
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return t('{{minutes}} 分钟前', { minutes })
  return minutes > 0
    ? t('{{hours}} 小时 {{minutes}} 分钟前', { hours, minutes })
    : t('{{hours}} 小时前', { hours })
}
