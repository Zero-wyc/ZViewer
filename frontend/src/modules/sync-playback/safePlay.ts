/**
 * 安全播放：浏览器自动播放策略会拦截未交互页面的 play() 并抛 NotAllowedError
 * 首次失败时自动静音重试，并回调 UI 更新静音状态
 */

export interface SafePlayOptions {
  /**
   * 因自动播放策略被强制静音时触发，UI 据此更新静音按钮
   */
  onAutoMuted?: () => void
}

/**
 * 尝试播放，NotAllowedError 时自动静音重试
 *
 * 播放器按影片重挂载后，异步回调仍持有旧的 video 元素：它已脱离文档树
 * 但 src 有效，对其 play() 会产生不受控制栏控制的游离声源（双声回声）
 * 因此脱离文档树的元素一律拒绝播放
 *
 * @param video 目标 video 元素
 * @param options 回调选项
 * @returns play() 的 Promise，重试结果不被吞掉
 */
export function safePlay(
  video: HTMLVideoElement,
  options?: SafePlayOptions
): Promise<void> {
  if (!video.isConnected) {
    console.warn(
      '[safePlay] 拒绝播放已脱离文档树的媒体元素（防游离声源/双声回声）:',
      video.tagName,
      (video.currentSrc || video.src || '').slice(0, 80)
    )
    return Promise.resolve()
  }
  return video.play().catch((err: DOMException) => {
    if (err?.name === 'NotAllowedError' && !video.muted) {
      video.muted = true
      options?.onAutoMuted?.()
      return video.play().catch((retryErr: DOMException) => {
        console.warn(
          '[safePlay] muted play retry also failed:',
          retryErr?.name,
          retryErr?.message
        )
      })
    }
    // 其他错误（如 AbortError 被 load() 中断）静默处理
    console.warn('[safePlay] play failed:', err?.name, err?.message)
  })
}
