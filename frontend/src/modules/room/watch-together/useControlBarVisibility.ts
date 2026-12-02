import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 控制栏显隐：桌面鼠标空闲 2s 隐藏，移动触摸显示后 3s 隐藏。
 * 隐藏模式开启后点击按钮立即隐藏并进入 2s 冷却，冷却结束才按指针位置/触摸显示。
 * 事件挂在 .zart-stage，pointerup 绑 window
 */
export function useControlBarVisibility({
  stageRef,
  isMobile,
}: {
  stageRef: React.RefObject<HTMLDivElement | null>
  isMobile: boolean
}) {
  // 移动端默认隐藏，触摸显示
  const [controlBarVisible, setControlBarVisible] = useState(!isMobile)
  const [controlBarHideMode, setControlBarHideMode] = useState(false)
  const controlBarCooldownRef = useRef<number>(0)
  const controlBarIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return

    const BOTTOM_HEIGHT = 80
    // 移动端 3s，桌面 2s 空闲隐藏
    const HIDE_DELAY = isMobile ? 3000 : 2000

    const clearIdleTimer = () => {
      if (controlBarIdleTimerRef.current) {
        clearTimeout(controlBarIdleTimerRef.current)
        controlBarIdleTimerRef.current = null
      }
    }

    const scheduleIdleHide = () => {
      clearIdleTimer()
      controlBarIdleTimerRef.current = setTimeout(() => {
        setControlBarVisible(false)
      }, HIDE_DELAY)
    }

    const handlePointerMove = (e: PointerEvent) => {
      if (controlBarHideMode) {
        const now = Date.now()
        if (now < controlBarCooldownRef.current) {
          // 冷却期间无视显示请求
          scheduleIdleHide()
          return
        }
        const rect = stage.getBoundingClientRect()
        const inBottom = e.clientY >= rect.bottom - BOTTOM_HEIGHT
        setControlBarVisible(inBottom)
        scheduleIdleHide()
        return
      }
      setControlBarVisible(true)
      // 触摸按住期间保持显示，松手后计时
      if (e.pointerType === 'touch') {
        clearIdleTimer()
        return
      }
      scheduleIdleHide()
    }

    const handlePointerLeave = (e: PointerEvent) => {
      // 部分浏览器触摸会派发 pointerleave，不据此隐藏
      if (e.pointerType === 'touch') return
      setControlBarVisible(false)
      clearIdleTimer()
    }

    const handlePointerDown = (e: PointerEvent) => {
      setControlBarVisible(true)
      // 触摸按住保持显示
      if (e.pointerType === 'touch' && !controlBarHideMode) {
        clearIdleTimer()
        return
      }
      handlePointerMove(e)
    }

    const handlePointerUp = (e: PointerEvent) => {
      // 触摸松开开始隐藏倒计时
      if (e.pointerType === 'touch' && !controlBarHideMode) {
        scheduleIdleHide()
      }
    }

    // touch 备用路径：旧设备不支持 PointerEvent
    const handleTouchStart = () => {
      setControlBarVisible(true)
      if (!controlBarHideMode) {
        clearIdleTimer()
      }
    }
    const handleTouchMove = () => {
      setControlBarVisible(true)
      if (!controlBarHideMode) {
        clearIdleTimer()
      }
    }
    const handleTouchEnd = () => {
      if (!controlBarHideMode) {
        scheduleIdleHide()
      }
    }

    stage.addEventListener('pointermove', handlePointerMove)
    stage.addEventListener('pointerleave', handlePointerLeave)
    stage.addEventListener('pointerdown', handlePointerDown)
    // pointerup 绑 window，任意位置松手都能计时
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    // touch 备用监听
    stage.addEventListener('touchstart', handleTouchStart, { passive: true })
    stage.addEventListener('touchmove', handleTouchMove, { passive: true })
    stage.addEventListener('touchend', handleTouchEnd, { passive: true })
    stage.addEventListener('touchcancel', handleTouchEnd, { passive: true })

    if (!isMobile) {
      // 桌面初始显示，随后按空闲逻辑隐藏
      scheduleIdleHide()
    }
    // 移动端初始隐藏，触摸显示

    return () => {
      stage.removeEventListener('pointermove', handlePointerMove)
      stage.removeEventListener('pointerleave', handlePointerLeave)
      stage.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
      stage.removeEventListener('touchstart', handleTouchStart)
      stage.removeEventListener('touchmove', handleTouchMove)
      stage.removeEventListener('touchend', handleTouchEnd)
      stage.removeEventListener('touchcancel', handleTouchEnd)
      clearIdleTimer()
    }
  }, [stageRef, controlBarHideMode, isMobile])

  const handleToggleHideMode = useCallback(() => {
    setControlBarHideMode((prev) => {
      const next = !prev
      if (next) {
        setControlBarVisible(false)
        controlBarCooldownRef.current = Date.now() + 2000
      } else {
        setControlBarVisible(true)
        controlBarCooldownRef.current = 0
      }
      return next
    })
  }, [])

  return {
    controlBarVisible,
    /** 隐藏模式开关状态（控制栏按钮视觉态用） */
    controlBarHideMode,
    /** 隐藏模式开关（控制栏按钮触发；开启即隐藏并进入 2s 冷却） */
    handleToggleHideMode,
  }
}
