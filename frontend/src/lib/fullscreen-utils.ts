/** 跨平台全屏工具：iOS Safari 不支持容器全屏，需降级为 CSS 模拟全屏 */

/** 是否 iOS / iPadOS 设备 */
export function isIOSDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined')
    return false
  const ua = navigator.userAgent
  // iPhone / iPod / iPad
  if (/iPhone|iPad|iPod/.test(ua)) return true
  // iPadOS 13+ 伪装成 macOS，但有触摸点；排除 Windows 触屏设备
  if (
    navigator.maxTouchPoints > 0 &&
    /Macintosh/.test(ua) &&
    !(window as unknown as { MSStream?: unknown }).MSStream
  ) {
    return true
  }
  return false
}

/** 是否支持容器（非 video）原生全屏；iOS Safari 对 div 调用 requestFullscreen 无效 */
export function supportsContainerFullscreen(): boolean {
  if (typeof document === 'undefined') return false
  // iOS 仅支持 video.webkitEnterFullscreen
  if (isIOSDevice()) return false
  if (document.fullscreenEnabled) return true
  // 旧版 WebKit 前缀
  const doc = document as Document & {
    webkitFullscreenEnabled?: boolean
  }
  if (doc.webkitFullscreenEnabled) return true
  return false
}

/** 当前全屏元素，含 WebKit 前缀 */
export function getFullscreenElement(): Element | null {
  if (typeof document === 'undefined') return null
  if (document.fullscreenElement) return document.fullscreenElement
  const doc = document as Document & {
    webkitFullscreenElement?: Element | null
    webkitCurrentFullScreenElement?: Element | null
  }
  return (
    doc.webkitFullscreenElement ?? doc.webkitCurrentFullScreenElement ?? null
  )
}

/** 元素自身是否原生全屏；排除 documentElement 与其它元素全屏的情况 */
export function isElementFullscreen(el: Element | null): boolean {
  if (!el) return false
  const fsEl = getFullscreenElement()
  if (!fsEl) return false
  if (fsEl === document.documentElement) return false
  return fsEl === el || el.contains(fsEl)
}

/** 退出全屏 */
export function exitFullscreen(): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve()
  if (document.exitFullscreen) {
    return document.exitFullscreen().catch(() => {})
  }
  const doc = document as Document & {
    webkitExitFullscreen?: () => void
    webkitCancelFullScreen?: () => void
  }
  if (doc.webkitExitFullscreen) {
    doc.webkitExitFullscreen()
    return Promise.resolve()
  }
  if (doc.webkitCancelFullScreen) {
    doc.webkitCancelFullScreen()
    return Promise.resolve()
  }
  return Promise.resolve()
}

/** 请求原生全屏，仅在 supportsContainerFullscreen() 为 true 时调用；失败时 reject */
export function requestFullscreen(el: HTMLElement): Promise<void> {
  if (el.requestFullscreen) {
    return el.requestFullscreen()
  }
  // 旧版 WebKit 前缀（Safari < 16.4）
  const webkitEl = el as HTMLElement & {
    webkitRequestFullscreen?: () => void
    webkitRequestFullScreen?: () => void
  }
  if (webkitEl.webkitRequestFullscreen) {
    webkitEl.webkitRequestFullscreen()
    return Promise.resolve()
  }
  if (webkitEl.webkitRequestFullScreen) {
    webkitEl.webkitRequestFullScreen()
    return Promise.resolve()
  }
  return Promise.reject(new Error('Fullscreen API not supported'))
}

/** 全屏状态变化事件名 */
export function getFullscreenChangeEvent(): string {
  if (typeof document === 'undefined') return 'fullscreenchange'
  if ('onfullscreenchange' in document) return 'fullscreenchange'
  if ('onwebkitfullscreenchange' in document) return 'webkitfullscreenchange'
  return 'fullscreenchange'
}

/** 注册全屏状态变化监听，返回取消监听函数 */
export function onFullscreenChange(callback: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  const eventName = getFullscreenChangeEvent()
  document.addEventListener(eventName, callback)
  // 标准与前缀事件都监听
  if (eventName !== 'fullscreenchange') {
    document.addEventListener('fullscreenchange', callback)
  }
  if (eventName !== 'webkitfullscreenchange') {
    document.addEventListener('webkitfullscreenchange', callback)
  }
  return () => {
    document.removeEventListener(eventName, callback)
    document.removeEventListener('fullscreenchange', callback)
    document.removeEventListener('webkitfullscreenchange', callback)
  }
}
