/** 一起听的 audio 元素操作（无 React 依赖） */

/**
 * 挂进 DOM：部分安卓浏览器仅为在播的 DOM 媒体元素建立 MediaSession
 * 重复挂载只会移动元素，无副作用
 */
export function mountMediaElement(el: HTMLAudioElement): void {
  if (el.parentElement) return
  el.setAttribute('aria-hidden', 'true')
  el.setAttribute('data-lt-media', '')
  el.style.display = 'none'
  document.body.appendChild(el)
}

/** 从 DOM 移除音频元素 */
export function unmountMediaElement(el: HTMLAudioElement): void {
  el.remove()
}

/**
 * 带退避重试的播放：后台时 play() 可能被拒（NotAllowedError），按 1s/2s/3s 重试
 * 重试前校验元素仍在 DOM 且 src 未变，避免已被接替的元素出声
 * el.error 置位时交 onBroken 换源自愈，返回 true 表示本次不再提示失败
 */
export function playAudioWithRetry(
  el: HTMLAudioElement,
  onGiveUp?: () => void,
  onBroken?: () => boolean
): void {
  const startSrc = el.src
  const attempt = (attemptsLeft: number): void => {
    void el.play().catch(() => {
      // 已在播放：前一次调用实际生效
      if (!el.paused) return
      // 加载失败：同一地址重试必然失败，转交换源
      if (el.error) {
        if (onBroken?.() === true) return
        onGiveUp?.()
        return
      }
      if (attemptsLeft <= 0) {
        onGiveUp?.()
        return
      }
      // 元素已被接替或清源
      if (!el.isConnected || el.src !== startSrc) return
      window.setTimeout(
        () => attempt(attemptsLeft - 1),
        1000 * (4 - attemptsLeft)
      )
    })
  }
  attempt(3)
}
