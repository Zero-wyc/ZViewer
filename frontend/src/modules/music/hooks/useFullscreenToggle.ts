/**
 * 页面全屏切换：对文档根节点请求全屏，监听 fullscreenchange 同步状态
 * iOS iPhone Safari 不支持元素全屏，静默失败
 */
import { useCallback, useEffect, useState } from 'react'

export function useFullscreenToggle() {
  const [isFullscreen, setIsFullscreen] = useState(
    () => document.fullscreenElement != null
  )

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement != null)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const toggle = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {})
    } else {
      void document.documentElement.requestFullscreen().catch(() => {})
    }
  }, [])

  return { isFullscreen, toggle }
}
