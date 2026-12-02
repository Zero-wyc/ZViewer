/**
 * 在 React 中管理 ArtPlayer 实例生命周期：挂载创建、卸载销毁
 * 模板在构造函数中同步生成，art.video 立即可用；下游组件等 art/video 就绪后再挂载
 */
import { useEffect, useRef, useState } from 'react'
import Artplayer from 'artplayer'
import type { Option } from 'artplayer'
import { configureArtStatics } from './art-shared'

export interface UseArtPlayerResult {
  containerRef: React.RefObject<HTMLDivElement | null>
  art: Artplayer | null
  video: HTMLVideoElement | null
}

export function useArtPlayer(
  buildOption: (container: HTMLDivElement) => Option
): UseArtPlayerResult {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [state, setState] = useState<{
    art: Artplayer
    video: HTMLVideoElement
  } | null>(null)
  // 构建函数始终读取最新闭包，实例只创建一次
  const buildOptionRef = useRef(buildOption)
  useEffect(() => {
    buildOptionRef.current = buildOption
  }, [buildOption])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    configureArtStatics()
    const art = new Artplayer(buildOptionRef.current(container))
    const video = art.video
    setState({ art, video })
    return () => {
      try {
        art.destroy(false)
      } catch (err) {
        console.warn('[useArtPlayer] destroy error:', err)
      }
      setState(null)
    }
  }, [])

  return {
    containerRef,
    art: state?.art ?? null,
    video: state?.video ?? null,
  }
}
