/**
 * Seek 策略：心跳校正与缓冲检测的纯函数
 */
import type { WatchTogetherState } from '../types'
import { SEEK_FOLLOW_THRESHOLD } from '../constants.ts'
import { normalizePlaybackRate } from './playback-rate.ts'

/** 硬 seek 阈值（秒）：差异超过此值直接跳转，小幅差异走软同步追赶 */
export const HARD_SEEK_THRESHOLD_SEC = 6

/** 软同步追赶的倍速增量 */
export const CATCH_UP_RATE_DELTA = 0.1

/** 软同步倍速上限，防止过度加速 */
export const CATCH_UP_MAX_RATE = 2.0

/**
 * 房主会向服务器上报真实进度。旧心跳如果触发房主 seek，异步 seeked
 * 会再次广播旧进度，撤销刚完成的拖动或跳过缓冲期间的内容。
 * 只有落后的观众可以加速，每帧心跳都以房间倍速为基准，退出追赶即恢复。
 */
export function getHeartbeatCorrection(
  localTime: number,
  state: Pick<
    WatchTogetherState,
    'currentTime' | 'playbackRate' | 'isPlaying' | 'isLive'
  >,
  isHost: boolean
): { playbackRate: number | null; seek: boolean } {
  if (isHost) return { playbackRate: null, seek: false }
  const rate = state.playbackRate > 0 ? state.playbackRate : 1
  const lag = state.currentTime - localTime
  const seek = !state.isLive && Math.abs(lag) > getAdaptiveSeekThreshold(rate)
  if (!seek) return { playbackRate: rate, seek: false }
  if (
    state.isPlaying &&
    lag > 0 &&
    lag <= HARD_SEEK_THRESHOLD_SEC &&
    rate < CATCH_UP_MAX_RATE
  ) {
    return {
      playbackRate: normalizePlaybackRate(
        Math.min(rate + CATCH_UP_RATE_DELTA, CATCH_UP_MAX_RATE)
      ),
      seek: false,
    }
  }
  return { playbackRate: rate, seek: true }
}

/**
 * 按倍速自适应的 seek 跟随阈值：max(SEEK_FOLLOW_THRESHOLD, playbackRate * 0.5)
 * 低于 6x 时都取 3s 基准，再高按倍速放大
 */
export function getAdaptiveSeekThreshold(playbackRate: number): number {
  return Math.max(SEEK_FOLLOW_THRESHOLD, playbackRate * 0.5)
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
