/**
 * 纯净模式：背景视频就绪时隐藏面板 UI，视频提升为全屏图层
 * 退出路径：Esc、双击、背景视频消失自动退出
 * 单击延迟 250ms 以区分双击；双击取消未决单击并退出
 */
import { useCallback, useEffect, useRef, useState } from 'react'

export interface UseImmersiveModeOptions {
  /** 背景视频存在时才可用，源消失时自动退出 */
  available: boolean
  /** 切换播放/暂停（纯净模式点按层的单击动作） */
  togglePlay: () => void
}

export function useImmersiveMode({
  available,
  togglePlay,
}: UseImmersiveModeOptions) {
  const [immersive, setImmersive] = useState(false)

  // 背景视频消失时自动退出，避免黑屏
  const [prevAvailable, setPrevAvailable] = useState(available)
  if (prevAvailable !== available) {
    setPrevAvailable(available)
    if (!available && immersive) setImmersive(false)
  }

  useEffect(() => {
    if (!immersive) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setImmersive(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [immersive])

  // 单击延迟 250ms 以区分双击；双击取消未决单击并退出
  const tapTimerRef = useRef<number | null>(null)
  // 清理未决的单击定时器
  useEffect(() => {
    return () => {
      if (tapTimerRef.current != null) {
        window.clearTimeout(tapTimerRef.current)
        tapTimerRef.current = null
      }
    }
  }, [immersive])

  const onTap = useCallback(
    (e: React.MouseEvent) => {
      if (e.detail >= 2) {
        if (tapTimerRef.current != null) {
          window.clearTimeout(tapTimerRef.current)
          tapTimerRef.current = null
        }
        setImmersive(false)
        return
      }
      if (tapTimerRef.current != null) {
        window.clearTimeout(tapTimerRef.current)
      }
      tapTimerRef.current = window.setTimeout(() => {
        tapTimerRef.current = null
        togglePlay()
      }, 250)
    },
    [togglePlay]
  )

  const enter = useCallback(() => setImmersive(true), [])
  const exit = useCallback(() => setImmersive(false), [])

  return { immersive, enter, exit, onTap }
}
