import { useEffect } from 'react'
import { useFullscreenOverlayStore } from '@/store/fullscreenOverlayStore'

export interface UseFullscreenOverlayHostOptions {
  /** 宿主标识（同一时刻只有一个宿主生效） */
  owner: string
  /** 全屏舞台元素（浮层的 portal 目标） */
  stageRef: React.RefObject<HTMLElement | null>
  /** 是否处于全屏（原生全屏或网页全屏） */
  active: boolean
  /** 控制栏是否可见：浮层与之同步显隐 */
  controlBarVisible: boolean
  /**
   * 全屏控制栏容器：实测高度写入浮层 store
   * 窄屏下按钮换行会让控制栏变高，静态偏移挡不住
   */
  barRef?: React.RefObject<HTMLElement | null>
}

/**
 * 把播放器舞台注册为全屏浮层宿主，退出全屏或卸载时注销
 */
export function useFullscreenOverlayHost({
  owner,
  stageRef,
  active,
  controlBarVisible,
  barRef,
}: UseFullscreenOverlayHostOptions): void {
  const publish = useFullscreenOverlayStore((s) => s.publish)
  const clear = useFullscreenOverlayStore((s) => s.clear)
  const setControlBarVisible = useFullscreenOverlayStore(
    (s) => s.setControlBarVisible
  )
  const setControlBarHeight = useFullscreenOverlayStore(
    (s) => s.setControlBarHeight
  )

  useEffect(() => {
    if (!active) {
      clear(owner)
      return undefined
    }
    publish(owner, stageRef.current)
    return () => clear(owner)
  }, [active, owner, publish, clear, stageRef])

  useEffect(() => {
    if (active) setControlBarVisible(controlBarVisible)
  }, [active, controlBarVisible, setControlBarVisible])

  // 实测控制栏高度：控制栏高度随视口宽度变化，用 ResizeObserver 跟随，
  // 并用轮询等待元素挂载（有视频源后才渲染）
  useEffect(() => {
    if (!active) {
      setControlBarHeight(0)
      return undefined
    }
    const measure = () => {
      const el = barRef?.current ?? null
      setControlBarHeight(el ? el.getBoundingClientRect().height : 0)
    }
    measure()
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    let observed: HTMLElement | null = null
    const timer = window.setInterval(() => {
      const el = barRef?.current ?? null
      if (el !== observed) {
        observer?.disconnect()
        if (el) observer?.observe(el)
        observed = el
        measure()
      }
    }, 300)
    return () => {
      window.clearInterval(timer)
      observer?.disconnect()
      setControlBarHeight(0)
    }
  }, [active, barRef, setControlBarHeight])
}
