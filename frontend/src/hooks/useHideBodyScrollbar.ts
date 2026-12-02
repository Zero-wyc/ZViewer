import { useEffect } from 'react'

/**
 * 挂载期间隐藏 body 滚动条（复用 index.css 的 .hide-scrollbar），滚动行为不变
 */
export function useHideBodyScrollbar() {
  useEffect(() => {
    // 主滚动条挂在 documentElement 上，两个根元素都要加类
    document.documentElement.classList.add('hide-scrollbar')
    document.body.classList.add('hide-scrollbar')
    return () => {
      document.documentElement.classList.remove('hide-scrollbar')
      document.body.classList.remove('hide-scrollbar')
    }
  }, [])
}
