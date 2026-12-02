/**
 * 手机端播放器全屏后的横竖屏切换：支持 lock 时锁定方向，否则给舞台加类名由 CSS 旋转。
 * 每次进入全屏从横屏开始，退出时解锁；类名只在对应视口方向生效
 */
import { useCallback, useEffect, useMemo, useState } from 'react'

/** 强制横屏类名（样式见 art-overrides.css） */
export const FORCE_LANDSCAPE_CLASS = 'zviewer-force-landscape'
/** 强制竖屏类名：物理横屏或锁定失败时反向旋转舞台 */
export const FORCE_PORTRAIT_CLASS = 'zviewer-force-portrait'

export type PlayerOrientation = 'landscape' | 'portrait'

type ScreenOrientationWithLock = ScreenOrientation & {
  lock?: (orientation: 'landscape' | 'portrait') => Promise<void>
  unlock?: () => void
}

function getScreenOrientation(): ScreenOrientationWithLock | undefined {
  if (typeof screen === 'undefined') return undefined
  return screen.orientation as ScreenOrientationWithLock | undefined
}

/** 浏览器是否支持锁定屏幕方向 */
export function supportsOrientationLock(): boolean {
  return typeof getScreenOrientation()?.lock === 'function'
}

/** 是否触屏设备 */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined') return false
  if (navigator.maxTouchPoints > 0) return true
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  )
}

async function lockOrientation(
  orientation: PlayerOrientation
): Promise<boolean> {
  const screenOrientation = getScreenOrientation()
  const lock = screenOrientation?.lock
  if (!screenOrientation || typeof lock !== 'function') return false
  try {
    await lock.call(screenOrientation, orientation)
    return true
  } catch {
    // 锁定失败交由调用方降级
    return false
  }
}

function unlockOrientation(): void {
  const screenOrientation = getScreenOrientation()
  if (typeof screenOrientation?.unlock !== 'function') return
  try {
    screenOrientation.unlock()
  } catch {
    // 部分实现要求全屏才能 unlock，失败可忽略
  }
}

export interface UsePlayerRotationOptions {
  /** 旋转目标元素 */
  stageRef: React.RefObject<HTMLElement | null>
  /** 是否全屏（原生或网页） */
  active: boolean
  /** 是否走 CSS 兜底（网页全屏无法锁定方向） */
  cssFallbackActive?: boolean
}

export interface PlayerRotation {
  /** 当前方向 */
  orientation: PlayerOrientation
  /** 是否强制横屏（按钮图标与高亮用） */
  forcedLandscape: boolean
  /** 是否显示旋转按钮 */
  canRotate: boolean
  toggle: () => void
}

export function usePlayerRotation({
  stageRef,
  active,
  cssFallbackActive = false,
}: UsePlayerRotationOptions): PlayerRotation {
  const touchDevice = useMemo(() => isTouchDevice(), [])
  const [lockUsable, setLockUsable] = useState(() => supportsOrientationLock())
  const [orientation, setOrientation] = useState<PlayerOrientation>('landscape')

  const useCssFallback = cssFallbackActive || !lockUsable

  // 每次进入全屏都从横屏开始
  useEffect(() => {
    if (!active) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 进入全屏属于会话切换，需重置为横屏
    setOrientation('landscape')
  }, [active])

  // CSS 兜底只切类名，否则锁定屏幕方向
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return undefined
    const cssFallbackNow = touchDevice && active && useCssFallback
    stage.classList.toggle(
      FORCE_LANDSCAPE_CLASS,
      cssFallbackNow && orientation === 'landscape'
    )
    stage.classList.toggle(
      FORCE_PORTRAIT_CLASS,
      cssFallbackNow && orientation === 'portrait'
    )
    if (!active || !touchDevice) {
      unlockOrientation()
      return undefined
    }
    if (useCssFallback) return undefined

    let cancelled = false
    void lockOrientation(orientation).then((ok) => {
      if (cancelled || ok) return
      // 锁定被拒绝时不显示旋转按钮
      setLockUsable(false)
    })
    return () => {
      cancelled = true
    }
  }, [stageRef, touchDevice, active, useCssFallback, orientation])

  useEffect(() => {
    // 捕获当时的元素，清理时 ref.current 可能已指向别的节点
    const stage = stageRef.current
    return () => {
      stage?.classList.remove(FORCE_LANDSCAPE_CLASS)
      stage?.classList.remove(FORCE_PORTRAIT_CLASS)
      unlockOrientation()
    }
  }, [stageRef])

  const canRotate = touchDevice && active && (useCssFallback || lockUsable)

  const toggle = useCallback(() => {
    setOrientation((prev) => (prev === 'landscape' ? 'portrait' : 'landscape'))
  }, [])

  return {
    orientation,
    forcedLandscape: touchDevice && active && orientation === 'landscape',
    canRotate,
    toggle,
  }
}
