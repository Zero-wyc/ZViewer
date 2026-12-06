/**
 * 直播起播兜底：attach 完成时直播还没有任何可播数据，play() 可能被拒绝
 * （AbortError / 无可用源）；观众端只在 isPlaying 变化时才会再 play 一次，
 * 房主不操作就一直停在暂停态。这里 play 后继续盯到 canplay，仍暂停就补一次。
 *
 * 同一个 video 只挂一个待重试，心跳每 2s 调用也不会堆积监听。
 * 用户主动暂停过（wasUserPaused）或元素已脱离文档树时不动手。
 */
import { safePlay } from './safePlay.ts'
import { wasUserPaused } from '../player/services/pause-intent.ts'

/** canplay 迟迟不来时的兜底重试延时 */
export const LIVE_START_RETRY_MS = 1200
/** HTMLMediaElement.HAVE_FUTURE_DATA：有数据可播 */
const HAVE_FUTURE_DATA = 3

interface PendingStart {
  timer: ReturnType<typeof setTimeout>
  onCanPlay: () => void
}

const pendingStarts = new WeakMap<HTMLVideoElement, PendingStart>()

function clearPendingStart(video: HTMLVideoElement): void {
  const pending = pendingStarts.get(video)
  if (!pending) return
  video.removeEventListener('canplay', pending.onCanPlay)
  clearTimeout(pending.timer)
  pendingStarts.delete(video)
}

/**
 * 直播首帧起播：仅在「应当播放却还暂停」时调用。
 *
 * @param video 目标元素
 * @param retryDelayMs 首帧未就绪的兜底延时（测试可注入）
 */
export function ensureLivePlaying(
  video: HTMLVideoElement,
  retryDelayMs: number = LIVE_START_RETRY_MS
): void {
  if (!video.isConnected || wasUserPaused(video)) return
  if (!video.paused) {
    clearPendingStart(video)
    return
  }

  void safePlay(video)
  // 已有可播数据：一次 play 就够，不需要兜底
  if (video.readyState >= HAVE_FUTURE_DATA) return
  // 已有待重试：本次 play 已发出，不重复注册
  if (pendingStarts.has(video)) return

  const onCanPlay = () => {
    clearPendingStart(video)
    if (!video.isConnected || wasUserPaused(video) || !video.paused) return
    void safePlay(video)
  }
  video.addEventListener('canplay', onCanPlay, { once: true })
  const timer = setTimeout(onCanPlay, retryDelayMs)
  pendingStarts.set(video, { timer, onCanPlay })
}
