/**
 * Seek 策略：观众端 seek 跟随与缓冲检测的纯函数
 */
import type { WatchTogetherState } from '../types'
import { SEEK_FOLLOW_THRESHOLD } from '../constants'

/** 硬 seek 阈值（秒）：差异超过此值直接跳转，小幅差异走软同步追赶 */
export const HARD_SEEK_THRESHOLD_SEC = 6

/** 软同步追赶的倍速增量 */
export const CATCH_UP_RATE_DELTA = 0.1

/** 软同步倍速上限，防止过度加速 */
export const CATCH_UP_MAX_RATE = 2.0

/**
 * 计算软同步追赶倍速：差异在阈值以上但未到硬 seek 阈值时，
 * 略提 playbackRate 渐进追赶，避免硬 seek 打断播放
 *
 * @param baseRate 房主广播的基准倍速
 * @returns baseRate + 0.1，封顶 CATCH_UP_MAX_RATE
 */
export function getCatchUpRate(baseRate: number): number {
  const rate = (baseRate || 1) + CATCH_UP_RATE_DELTA
  return Math.min(rate, CATCH_UP_MAX_RATE)
}

/**
 * 差异是否落在软同步区间（threshold < diff ≤ HARD_SEEK_THRESHOLD_SEC）
 */
export function shouldSoftSync(
  localTime: number,
  hostTime: number,
  playbackRate: number
): boolean {
  const threshold = getAdaptiveSeekThreshold(playbackRate)
  const diff = Math.abs(localTime - hostTime)
  return diff > threshold && diff <= HARD_SEEK_THRESHOLD_SEC
}

/**
 * 按倍速自适应的 seek 跟随阈值：max(SEEK_FOLLOW_THRESHOLD, playbackRate * 0.5)
 * 低于 6x 时都取 3s 基准，再高按倍速放大
 */
export function getAdaptiveSeekThreshold(playbackRate: number): number {
  return Math.max(SEEK_FOLLOW_THRESHOLD, playbackRate * 0.5)
}

/**
 * 观众是否需要 seek 到房主进度
 */
export function shouldSeekToHost(
  localTime: number,
  hostTime: number,
  playbackRate: number
): boolean {
  const threshold = getAdaptiveSeekThreshold(playbackRate)
  return Math.abs(localTime - hostTime) > threshold
}

/**
 * 目标时间是否落在 video 的缓冲范围内：true 可直接 seek，
 * false 需要调引擎 seekTo 重新加载
 */
export function isInBufferedRange(
  video: HTMLVideoElement,
  time: number
): boolean {
  for (let i = 0; i < video.buffered.length; i++) {
    if (time >= video.buffered.start(i) && time <= video.buffered.end(i)) {
      return true
    }
  }
  return false
}

/**
 * 当前源是否为 MSE 流：DASH 或带 audioUrl 的源 seek 需调引擎 seekTo，
 * 普通 mp4 直链由浏览器原生处理
 */
export function isMseStream(state: WatchTogetherState): boolean {
  return state.format === 'dash' || !!state.audioUrl
}

/**
 * 向前跳转的缓冲容差（秒）：目标紧贴活动缓冲边缘时走普通 seek，
 * 让顺序下载自然补上，省掉 MSE 重载的清理与 init 重建
 */
export const FORWARD_BUFFER_TOLERANCE_SEC = 10

/**
 * 目标时间距活动缓冲边缘的缺口（秒），活动边缘即最后一个缓冲区间的末尾
 * 目标已在缓冲内、在边缘之前或没有任何缓冲时返回 null
 * 缺口 ≤ FORWARD_BUFFER_TOLERANCE_SEC 时等下载补上，过大必须走 MSE Range seek，
 * 否则要干等下载穿过整个缺口
 */
export function getGapFromLiveEdge(
  video: HTMLVideoElement,
  time: number
): number | null {
  if (isInBufferedRange(video, time)) return null
  if (video.buffered.length === 0) return null
  const liveEnd = video.buffered.end(video.buffered.length - 1)
  const gap = time - liveEnd
  return gap > 0 ? gap : null
}
