/**
 * 恢复上次播放位置：attach 完成后把播放位置定位到目标时间。
 *
 * 原生 MP4 在 readyState=HAVE_METADATA 时 seekable 往往还是空区间，
 * 这时直接写 video.currentTime 会被浏览器丢弃（读回来仍是 0）。
 * 房主刷新后就表现为「源恢复了、画面在第 0 秒」，必须等可 seek 区间覆盖目标再写，
 * 写完还要回读校验；超时返回 false，交给调用方决定从头播还是提示。
 */

export interface ResumeSeekOptions {
  /** 总等待上限（毫秒），默认 8s */
  timeoutMs?: number
  /** 视为已到位的容差（秒），默认 0.6s */
  toleranceSec?: number
  /** 轮询间隔（毫秒），默认 100ms */
  pollMs?: number
}

/** seekable 区间是否覆盖目标位置 */
export function canSeekTo(
  video: HTMLVideoElement,
  target: number,
  toleranceSec: number
): boolean {
  const ranges = video.seekable
  if (!ranges || ranges.length === 0) return false
  const end = ranges.end(ranges.length - 1)
  return Number.isFinite(end) && end >= target - toleranceSec
}

/** 写一次 currentTime，返回是否写入成功（不等于生效） */
function trySetCurrentTime(video: HTMLVideoElement, target: number): boolean {
  try {
    video.currentTime = target
    return true
  } catch {
    return false
  }
}

function isAtTarget(
  video: HTMLVideoElement,
  target: number,
  toleranceSec: number
): boolean {
  return Math.abs(video.currentTime - target) <= toleranceSec
}

/**
 * 把播放位置定位到 target，成功返回 true。
 *
 * 循环条件放宽到 readyState >= HAVE_NOTHING 之后：
 * 部分源（MSE 直播、无 Range 的服务器）永远没有 seekable 区间，
 * 但允许直接写 currentTime；每次写完都回读校验，写不进去就继续等。
 */
export async function seekToResumeTime(
  video: HTMLVideoElement,
  target: number,
  options: ResumeSeekOptions = {}
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 8000
  const toleranceSec = options.toleranceSec ?? 0.6
  const pollMs = options.pollMs ?? 100

  if (!Number.isFinite(target) || target <= 0) return true
  if (isAtTarget(video, target, toleranceSec)) return true

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (canSeekTo(video, target, toleranceSec) || video.readyState >= 2) {
      if (
        trySetCurrentTime(video, target) &&
        isAtTarget(video, target, toleranceSec)
      ) {
        return true
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }

  // 收尾再试一次：超时前刚好就绪的源也能救回来
  return (
    trySetCurrentTime(video, target) && isAtTarget(video, target, toleranceSec)
  )
}
