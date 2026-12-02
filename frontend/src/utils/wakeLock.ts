/**
 * 屏幕 Wake Lock 管理：仅移动 / 平板持锁，桌面、页面不可见或 PiP 时不介入
 * generation + pending 标志防止并发 request / release 竞态；状态变化 50ms debounce 同步
 * 浏览器切后台强制释放后回前台自动重取，pagehide / pageshow 同步页面状态
 */

interface WakeLockSentinelLike {
  released: boolean
  release(): Promise<void>
  addEventListener(type: 'release', listener: () => void): void
}

type WakeLockAwareNavigator = Navigator & {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>
  }
}

let sentinel: WakeLockSentinelLike | null = null
let requestPending = false
let releasePending = false
let generation = 0
let pageActive = true
let wantKeepAwake = false
let listenersBound = false
let syncTimer: number | null = null

function isSupported(): boolean {
  const nav = navigator as WakeLockAwareNavigator
  return typeof nav.wakeLock?.request === 'function'
}

/** 仅移动 / 平板持锁，桌面接显示器电源策略 */
function isMobileDevice(): boolean {
  const ua = navigator.userAgent
  const isIpadOs =
    /Mac/.test(ua) &&
    typeof navigator.maxTouchPoints === 'number' &&
    navigator.maxTouchPoints > 1
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || isIpadOs
}

function shouldKeepAwake(): boolean {
  return (
    wantKeepAwake &&
    pageActive &&
    isSupported() &&
    document.visibilityState === 'visible' &&
    !document.pictureInPictureElement
  )
}

async function request(): Promise<void> {
  if (sentinel || requestPending || releasePending || !shouldKeepAwake()) return
  requestPending = true
  const gen = generation
  try {
    const nav = navigator as WakeLockAwareNavigator
    const next = await nav.wakeLock!.request('screen')
    sentinel = next
    // 系统释放锁（如切后台）后同步状态并重取
    next.addEventListener('release', () => {
      if (sentinel !== next) return
      sentinel = null
      syncDebounced()
    })
    // await 期间状态翻转则补释放
    if (gen !== generation || !shouldKeepAwake() || next.released) {
      await release()
    }
  } catch (err) {
    console.warn('[wakeLock] request failed:', err)
  } finally {
    requestPending = false
    if (gen !== generation && shouldKeepAwake()) syncDebounced()
  }
}

async function release(): Promise<void> {
  generation++
  const current = sentinel
  if (releasePending) return
  if (!current) return
  releasePending = true
  try {
    await current.release()
    if (sentinel === current) sentinel = null
  } catch (err) {
    console.warn('[wakeLock] release failed:', err)
  } finally {
    releasePending = false
    if (!sentinel && shouldKeepAwake()) syncDebounced()
  }
}

function sync(): void {
  void (shouldKeepAwake() ? request() : release())
}

function syncDebounced(): void {
  if (syncTimer !== null) clearTimeout(syncTimer)
  syncTimer = window.setTimeout(() => {
    syncTimer = null
    sync()
  }, 50)
}

function bindGlobalListeners(): void {
  if (listenersBound) return
  listenersBound = true
  // 页面隐藏时浏览器强制释放锁，回前台重取
  document.addEventListener('visibilitychange', syncDebounced)
  // PiP 播放时页面本体不可见，无需常亮；退出 PiP 恢复
  document.addEventListener('enterpictureinpicture', () => {
    void release()
  })
  document.addEventListener('leavepictureinpicture', syncDebounced)
  // pagehide 立即释放，pageshow 重新同步
  window.addEventListener('pagehide', () => {
    pageActive = false
    if (syncTimer !== null) clearTimeout(syncTimer)
    void release()
  })
  window.addEventListener('pageshow', () => {
    pageActive = true
    syncDebounced()
  })
}

/** 声明是否需要常亮；enabled 未变化时也同步一次，补偿页面可见性等外部条件变化 */
export function setWakeLockEnabled(enabled: boolean): void {
  bindGlobalListeners()
  const next = enabled && isMobileDevice()
  wantKeepAwake = next
  syncDebounced()
}
