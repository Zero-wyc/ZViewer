/**
 * 客户端进度推算
 *
 * 房主离线、服务器接管广播时，观众端在两次 server-heartbeat 之间本地推算，
 * 不必每 2s 才更新一次。公式与后端 playbackMemoryService.advanceState 一致：
 * currentTime + elapsed(秒) * playbackRate，暂停时不加。
 */
import type { WatchTogetherState } from '@/modules/sync-playback/types'

/**
 * 推算当前播放进度
 *
 * @param state 最近一次收到的状态，updatedAt 为毫秒时间戳
 * @returns currentTime，秒
 */
export function estimateCurrentTime(
  state: WatchTogetherState & { updatedAt?: number }
): number {
  if (!state.isPlaying) {
    return state.currentTime
  }

  const updatedAt = state.updatedAt ?? Date.now()
  const elapsedSec = (Date.now() - updatedAt) / 1000
  const estimated = state.currentTime + elapsedSec * state.playbackRate

  // 超过时长则停止在末尾
  if (state.duration && estimated >= state.duration) {
    return state.duration
  }

  return estimated
}

/** 基于推算进度判断是否已播完 */
export function isPlaybackEnded(
  state: WatchTogetherState & { updatedAt?: number }
): boolean {
  if (!state.duration) return false
  return estimateCurrentTime(state) >= state.duration
}
