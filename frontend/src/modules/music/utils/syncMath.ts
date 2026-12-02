/**
 * 一起听同步进度计算，供 useListenTogether 与单测复用
 */
import type { MusicSyncState } from '../types'

/** 补偿上限（秒）：updatedAt 与本地时钟偏差超过该值视为时钟不同源，放弃补偿 */
export const SYNC_COMPENSATION_MAX_SEC = 10

/**
 * 按 updatedAt 外推当前进度：positionSec 是房主快照时的进度，播放中加 elapsed，暂停原样返回
 * updatedAt 缺失、时钟倒挂或偏差超限时退回原值
 */
export function compensatePositionSec(payload: MusicSyncState): number {
  if (!payload.isPlaying || !Number.isFinite(payload.updatedAt)) {
    return payload.positionSec
  }
  const elapsed = (Date.now() - payload.updatedAt) / 1000
  if (elapsed <= 0 || elapsed > SYNC_COMPENSATION_MAX_SEC) {
    return payload.positionSec
  }
  return payload.positionSec + elapsed
}
