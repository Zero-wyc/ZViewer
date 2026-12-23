/**
 * 播放倍速精度与显示格式化纯函数
 */

/**
 * 收敛倍速浮点误差（最多 3 位小数）：消除反复加法产生的 1.6000000000000005 等长尾，
 * 同时保留 0.75 / 1.25 等正常档位精度
 */
export function normalizePlaybackRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return rate
  return Math.round(rate * 1000) / 1000
}

/** 控制栏倍速文本：只保留有效小数位，避免原始浮点撑破按钮 */
export function formatPlaybackRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '1'
  return String(normalizePlaybackRate(rate))
}
