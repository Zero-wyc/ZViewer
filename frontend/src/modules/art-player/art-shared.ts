/**
 * ArtPlayer 共享基础设施：全局静态配置、观众端只读拦截、插槽元素工厂
 * ArtPlayer 的 click / dblclick / 进度条交互绑在内部元素上，需在 $player 的 capture 阶段拦截，
 * 且不能影响项目绑定在 video 上的监听器
 * 本项目始终保持 option.url 为空，ArtPlayer 内置的 video:error 自动重连退化为 loading，不会覆盖引擎管理的 src
 */
import Artplayer from 'artplayer'

/** 全局静态配置只执行一次 */
let staticsConfigured = false
export function configureArtStatics(): void {
  if (staticsConfigured) return
  staticsConfigured = true
  // 禁用内置右键菜单，项目使用自有 VideoStatsMenu（绑定 video contextmenu）
  Artplayer.CONTEXTMENU = false
}

/** 创建插槽元素，作为 ArtPlayer control/layer 的 html 内容，供 React Portal 渲染 */
export function createSlot(className: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = className
  return el
}

export interface ViewerGuardOptions {
  /**
   * 观众点击进度条时调用，事件总会被阻断以防 ArtPlayer 拖拽
   */
  onProgressPointerDown?: (
    e: PointerEvent,
    progressEl: HTMLDivElement
  ) => boolean
  /**
   * 观众双击视频时调用，替代 ArtPlayer 内置双击全屏
   */
  onVideoDblClick?: () => void
}

/**
 * 观众端只读守卫：阻断视频 click/dblclick 与进度条区域交互，双击全屏交由 onVideoDblClick
 * 返回清理函数；art destroy 时调用，避免元素复用时重复绑定
 */
export function installViewerGuards(
  art: Artplayer,
  options: ViewerGuardOptions
): () => void {
  const { $player, $video, $progress } = art.template
  const disposers: (() => void)[] = []

  const on = (el: HTMLElement, type: string, fn: (e: Event) => void): void => {
    el.addEventListener(type, fn, true)
    disposers.push(() => el.removeEventListener(type, fn, true))
  }

  // ArtPlayer 在 $video 上绑定 click → art.toggle()
  const blockVideoClick = (e: Event) => {
    if (e.target === $video) {
      e.stopPropagation()
    }
  }
  on($player, 'click', blockVideoClick)
  const blockVideoDblClick = (e: Event) => {
    if (e.target === $video) {
      e.stopPropagation()
      options.onVideoDblClick?.()
    }
  }
  on($player, 'dblclick', blockVideoDblClick)

  // 大播放按钮：ArtPlayer 在 $state 上绑定 click → art.play()，观众点击会在本地播放并与房主脱同步
  const { $state } = art.template
  const blockStateClick = (e: Event) => {
    if (e.target instanceof Node && $state.contains(e.target)) {
      e.stopPropagation()
    }
  }
  on($player, 'click', blockStateClick)

  // 进度条交互拦截
  const isOnProgress = (e: Event) =>
    e.target instanceof Node && $progress.contains(e.target)

  const pointerHandler = (e: Event) => {
    if (!isOnProgress(e)) return
    const consumed = options.onProgressPointerDown?.(
      e as PointerEvent,
      $progress
    )
    // 观众进度条永远只读，无论是否消费都阻断
    e.stopPropagation()
    e.preventDefault()
    void consumed
  }
  on($player, 'pointerdown', pointerHandler)

  const blockProgress = (e: Event) => {
    if (isOnProgress(e)) {
      e.stopPropagation()
    }
  }
  on($player, 'mousedown', blockProgress)
  on($player, 'touchstart', blockProgress)
  on($player, 'click', blockProgress)

  return () => {
    disposers.forEach((d) => d())
  }
}

/** 计算指针在进度条上对应的时间（秒） */
export function timeFromProgressEvent(
  clientX: number,
  progressEl: HTMLDivElement,
  duration: number
): number {
  const rect = progressEl.getBoundingClientRect()
  if (rect.width <= 0 || !Number.isFinite(duration) || duration <= 0) return 0
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
  return ratio * duration
}
