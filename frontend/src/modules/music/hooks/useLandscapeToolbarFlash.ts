/**
 * 手机横屏工具栏显隐：默认隐藏，触摸任意处亮起 3s
 * 触屏无 hover，常显会压在歌词面板上；桌面矮窗口走 group-hover 分支
 */
import { useCallback, useEffect, useRef, useState } from 'react'

export function useLandscapeToolbarFlash(isLandscapeShort: boolean) {
  const [landscapeToolbarVisible, setLandscapeToolbarVisible] = useState(false)
  const landscapeToolbarTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  const flashLandscapeToolbar = useCallback(() => {
    if (!isLandscapeShort) return
    setLandscapeToolbarVisible(true)
    if (landscapeToolbarTimerRef.current)
      clearTimeout(landscapeToolbarTimerRef.current)
    landscapeToolbarTimerRef.current = setTimeout(
      () => setLandscapeToolbarVisible(false),
      3000
    )
  }, [isLandscapeShort])
  // 离开横屏时复位显隐态
  const [prevLandscapeShort, setPrevLandscapeShort] = useState(isLandscapeShort)
  if (prevLandscapeShort !== isLandscapeShort) {
    setPrevLandscapeShort(isLandscapeShort)
    if (!isLandscapeShort) setLandscapeToolbarVisible(false)
  }
  useEffect(() => {
    return () => {
      if (landscapeToolbarTimerRef.current)
        clearTimeout(landscapeToolbarTimerRef.current)
    }
  }, [])
  return { landscapeToolbarVisible, flashLandscapeToolbar }
}
