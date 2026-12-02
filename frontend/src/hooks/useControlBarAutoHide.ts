/**
 * 控制栏自动隐藏：桌面端默认显示、5s 无操作隐藏；移动端默认隐藏、轻点显示
 * 点播放器画面切换显隐，鼠标离开播放区域立即隐藏
 */
import { useEffect, useRef, useState } from 'react'

export type ControlBarInteraction =
  'normal' | 'quiet' | 'ignore' | 'swallow' | 'toggle'

/**
 * 交互类型：move 是悬停移动（仅桌面端），down 是按下或触摸开始
 * 悬停不能触发关闭分屏这类带副作用的动作
 */
export type ControlBarInteractionKind = 'move' | 'down'

export interface UseControlBarAutoHideOptions {
  /** 桌面端自动隐藏延迟 (ms)，默认 5000 */
  desktopDelay?: number
  /** 移动端自动隐藏延迟 (ms)，默认 5000 */
  mobileDelay?: number
  /** 是否禁用自动隐藏（始终显示），默认 false */
  disabled?: boolean
  /**
   * 判定一次交互的性质：
   * - normal：正常唤醒控制栏（默认）
   * - quiet：不唤醒、也不收起控制栏（例如点或划过评论区）
   * - ignore：不唤醒、收起控制栏
   * - swallow：不唤醒、收起控制栏，并回调 onBlockedInteraction
   * - toggle：切换控制栏显隐（点播放器画面本身）
   */
  resolveInteraction?: (
    target: EventTarget | null,
    kind: ControlBarInteractionKind
  ) => ControlBarInteraction
  /** 判定为 swallow 的按下/触摸时回调（例如只关闭分屏评论区） */
  onBlockedInteraction?: () => void
}

export function useControlBarAutoHide(
  stageRef: React.RefObject<HTMLElement | null>,
  options: UseControlBarAutoHideOptions = {}
): boolean {
  const {
    desktopDelay = 5000,
    mobileDelay = 5000,
    disabled = false,
    resolveInteraction,
    onBlockedInteraction,
  } = options

  // 移动端检测
  const [isMobile] = useState(
    () =>
      typeof window !== 'undefined' &&
      (window.matchMedia('(pointer: coarse)').matches ||
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent))
  )

  // 移动端默认隐藏，桌面端默认显示
  const [controlBarVisible, setControlBarVisible] = useState(!isMobile)
  // effect 重跑时用来判断是否还有可见的控制栏需要重新挂上隐藏计时
  const controlBarVisibleRef = useRef(controlBarVisible)
  // 渲染期同步：事件回调与其它 effect 读到的必须是最新可见性
  // eslint-disable-next-line react-hooks/refs -- 同上，事件里同步读取需要最新值
  controlBarVisibleRef.current = controlBarVisible
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 最近一次点画面收起的时间，此后极短窗口内的 pointermove 不唤醒
  const lastClickHideAtRef = useRef(0)
  // 最近一次交互是否被豁免（松手后不重新显示、不重新计时）
  const blockedRef = useRef(false)
  // 本次触摸是否起始于播放器内，决定松手后是否开始隐藏计时
  const stagePointerActiveRef = useRef(false)
  // 判定回调走 ref：调用方常传内联箭头函数，放进依赖会反复重启 effect
  // 并清掉空闲隐藏计时，控制栏就再也收不起来
  const resolveInteractionRef = useRef(resolveInteraction)
  const onBlockedInteractionRef = useRef(onBlockedInteraction)
  // eslint-disable-next-line react-hooks/refs -- 事件回调里始终要读最新的判定逻辑
  resolveInteractionRef.current = resolveInteraction
  // eslint-disable-next-line react-hooks/refs -- 同上
  onBlockedInteractionRef.current = onBlockedInteraction

  useEffect(() => {
    /** 同时更新 state 与 ref：同一次事件里后续逻辑要读到最新可见性 */
    const setVisible = (next: boolean) => {
      controlBarVisibleRef.current = next
      setControlBarVisible(next)
    }

    if (disabled) {
      setVisible(true)
      return
    }

    const stage = stageRef.current
    if (!stage) return

    const HIDE_DELAY = isMobile ? mobileDelay : desktopDelay
    // 点击画面收起后，pointermove 唤醒的抑制窗口
    const CLICK_HIDE_SUPPRESS_MS = 250

    const clearIdleTimer = () => {
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current)
        idleTimerRef.current = null
      }
    }

    const scheduleIdleHide = () => {
      clearIdleTimer()
      idleTimerRef.current = setTimeout(() => {
        setVisible(false)
      }, HIDE_DELAY)
    }

    /** 立即收起控制栏，并记录时间用于抑制随后的 pointermove 唤醒 */
    const hideNow = () => {
      clearIdleTimer()
      setVisible(false)
      lastClickHideAtRef.current = Date.now()
    }

    /** 返回本次交互的判定；未配置时一律 normal */
    const classify = (
      target: EventTarget | null,
      kind: ControlBarInteractionKind
    ): ControlBarInteraction => {
      const resolve = resolveInteractionRef.current
      if (!resolve) return 'normal'
      try {
        return resolve(target, kind)
      } catch {
        return 'normal'
      }
    }

    /** 命中 quiet/ignore/swallow：按语义处理，不按普通交互唤醒 */
    const handleBlocked = (mode: ControlBarInteraction) => {
      blockedRef.current = true
      if (mode === 'quiet') {
        // 评论区里：既不收起也不唤醒，保留原有的隐藏计时
        return
      }
      clearIdleTimer()
      setVisible(false)
      if (mode === 'swallow') onBlockedInteractionRef.current?.()
    }

    /** 点播放器画面：切换控制栏显隐 */
    const handleToggle = (pointerType: string) => {
      if (controlBarVisibleRef.current) {
        hideNow()
        return
      }
      setVisible(true)
      if (pointerType === 'touch') {
        // 触摸按住期间保持可见，松开（pointerup）后再计时
        clearIdleTimer()
      } else {
        scheduleIdleHide()
      }
    }

    const handlePointerMove = (e: PointerEvent) => {
      // 触摸（以及 pointerType 为空的触摸事件）不靠 pointermove 唤醒：一次轻点
      // 会先派发 pointermove，若在这里唤醒，紧随的 pointerdown 会读到「已显示」
      // 并判成 swallow。移动端不靠 hover 唤醒，桌面端鼠标移动照常唤醒
      if (isMobile || e.pointerType !== 'mouse') return
      // 悬停只做显隐，不允许触发 swallow 这类副作用
      const mode = classify(e.target, 'move')
      if (mode !== 'normal') {
        handleBlocked(mode)
        return
      }
      if (
        !controlBarVisibleRef.current &&
        Date.now() - lastClickHideAtRef.current < CLICK_HIDE_SUPPRESS_MS
      ) {
        // 刚点画面收起，忽略紧随其后的轻微移动
        return
      }
      blockedRef.current = false
      setVisible(true)
      scheduleIdleHide()
    }

    const handlePointerLeave = (e: PointerEvent) => {
      // 触摸场景不因 pointerleave 隐藏
      if (e.pointerType === 'touch') return
      setVisible(false)
      clearIdleTimer()
    }

    const handlePointerDown = (e: PointerEvent) => {
      const mode = classify(e.target, 'down')
      if (mode === 'toggle') {
        stagePointerActiveRef.current = true
        blockedRef.current = false
        handleToggle(e.pointerType)
        return
      }
      if (mode !== 'normal') {
        stagePointerActiveRef.current = false
        handleBlocked(mode)
        return
      }
      stagePointerActiveRef.current = true
      blockedRef.current = false
      setVisible(true)
      // 移动端触摸：按住期间一直显示，松开后再计时隐藏
      if (e.pointerType === 'touch') {
        clearIdleTimer()
        return
      }
      handlePointerMove(e)
    }

    const handlePointerUp = (e: PointerEvent) => {
      // 只有起始于播放器内的触摸才在松手后开始隐藏计时，评论区的触摸不续命
      if (e.pointerType === 'touch') {
        const startedInStage = stagePointerActiveRef.current
        stagePointerActiveRef.current = false
        if (!startedInStage || blockedRef.current) return
        if (!controlBarVisibleRef.current) return
        scheduleIdleHide()
      }
    }

    // touch 事件兜底：仅用于不支持 PointerEvent 的浏览器。
    // 支持 PointerEvent 时忽略 touch，否则一次轻点会被 pointerdown 与 touchstart
    // 各判一次，第二次读到刚唤醒的状态（分屏下是 swallow），把评论区关掉
    const pointerEventsSupported =
      typeof window !== 'undefined' && 'PointerEvent' in window
    const handleTouchStart = (e: TouchEvent) => {
      if (pointerEventsSupported) return
      const mode = classify(e.target, 'down')
      if (mode === 'toggle') {
        stagePointerActiveRef.current = true
        blockedRef.current = false
        handleToggle('touch')
        return
      }
      if (mode !== 'normal') {
        stagePointerActiveRef.current = false
        handleBlocked(mode)
        return
      }
      stagePointerActiveRef.current = true
      blockedRef.current = false
      setVisible(true)
      clearIdleTimer()
    }
    const handleTouchMove = (e: TouchEvent) => {
      if (pointerEventsSupported) return
      const mode = classify(e.target, 'move')
      if (mode !== 'normal') {
        handleBlocked(mode)
        return
      }
      setVisible(true)
      clearIdleTimer()
    }
    const handleTouchEnd = () => {
      if (pointerEventsSupported) return
      const startedInStage = stagePointerActiveRef.current
      stagePointerActiveRef.current = false
      if (!startedInStage || blockedRef.current) return
      if (!controlBarVisibleRef.current) return
      scheduleIdleHide()
    }

    // 播放器外按下不唤醒控制栏，仅在无计时时补一个，避免在评论区操作时续命
    const handleDocumentPointerDown = (e: PointerEvent) => {
      const stage = stageRef.current
      if (!stage) return
      if (e.target instanceof Node && stage.contains(e.target)) return
      stagePointerActiveRef.current = false
      if (!idleTimerRef.current) scheduleIdleHide()
    }

    stage.addEventListener('pointermove', handlePointerMove)
    stage.addEventListener('pointerleave', handlePointerLeave)
    // 捕获阶段监听：播放器内部可能 stopPropagation，冒泡阶段收不到
    stage.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('pointerdown', handleDocumentPointerDown, true)
    // 绑到 window：手指在任意位置松开都能开始隐藏计时
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    stage.addEventListener('touchstart', handleTouchStart, {
      passive: true,
      capture: true,
    })
    stage.addEventListener('touchmove', handleTouchMove, { passive: true })
    stage.addEventListener('touchend', handleTouchEnd, { passive: true })
    stage.addEventListener('touchcancel', handleTouchEnd, { passive: true })

    if (!isMobile) {
      // 桌面端默认显示，随后按空闲逻辑隐藏
      scheduleIdleHide()
    } else if (controlBarVisibleRef.current) {
      // 移动端初始隐藏，但 effect 重跑时可能正显示着，需重新挂上计时
      scheduleIdleHide()
    }

    return () => {
      stage.removeEventListener('pointermove', handlePointerMove)
      stage.removeEventListener('pointerleave', handlePointerLeave)
      stage.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener(
        'pointerdown',
        handleDocumentPointerDown,
        true
      )
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
      stage.removeEventListener('touchstart', handleTouchStart, {
        capture: true,
      })
      stage.removeEventListener('touchmove', handleTouchMove)
      stage.removeEventListener('touchend', handleTouchEnd)
      stage.removeEventListener('touchcancel', handleTouchEnd)
      clearIdleTimer()
    }
  }, [stageRef, isMobile, desktopDelay, mobileDelay, disabled])

  return controlBarVisible
}
