/**
 * 一起听服务器权威同步的纯函数
 * 服务器每 2s 广播 music:sync-heartbeat(source='server')，positionSec 已按服务器时间轴外推到当前时刻
 */

/**
 * 判断观众本地进度是否需要向服务器目标进度对齐（seek）。
 *
 * @param currentSec 观众本地进度（audio.currentTime）
 * @param targetSec  服务器权威进度（心跳 state.positionSec，已外推）
 * @param thresholdSec 对齐阈值（秒），默认 2，小偏差自然播放避免频繁 seek
 */
export function needsMusicAlign(
  currentSec: number,
  targetSec: number,
  thresholdSec: number = 2
): boolean {
  if (!Number.isFinite(currentSec) || !Number.isFinite(targetSec)) return false
  return Math.abs(currentSec - targetSec) > thresholdSec
}
