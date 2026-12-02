import type { AvailabilityItem } from './types'

/** 可用性结果按来源与规则两类分别建键，避免同名规则互相覆盖 */
export const availabilityKey = (item: AvailabilityItem) =>
  item.library ? `source:${item.library}:${item.id}` : `rule:${item.id}`

/** 停用规则是 ok=true 带说明文字，不算失败项 */
export const isFailedAvailability = (item: AvailabilityItem | undefined) =>
  Boolean(item && !item.ok)
