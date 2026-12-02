/**
 * 悬浮工具栏限高滚动（横屏矮窗口）：超出容器时约束高度并开放滚动
 * 只测量文档流内子元素，scrollHeight 会把侧挂队列的定位溢出算进来，导致状态反复切换
 * 仅在滚动激活时开放 overflow；侧挂弹窗此时改为 sheet，避免被栏体裁掉
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

export function useToolbarScrollable() {
  const toolbarRef = useRef<HTMLDivElement>(null)
  const [scrollable, setScrollable] = useState(false)

  const measure = useCallback(() => {
    const el = toolbarRef.current
    if (!el) return
    // scrollHeight includes the side queue's positioned overflow. Measure only
    // in-flow children to avoid alternating state when the popup becomes a sheet.
    const contentBottom = Array.from(el.children).reduce((bottom, child) => {
      if (!(child instanceof HTMLElement)) return bottom
      const position = getComputedStyle(child).position
      if (position === 'absolute' || position === 'fixed') return bottom
      return Math.max(bottom, child.offsetTop + child.offsetHeight)
    }, 0)
    const paddingBottom = parseFloat(getComputedStyle(el).paddingBottom) || 0
    setScrollable(contentBottom + paddingBottom > el.clientHeight + 1)
  }, [])

  // 条件图标增减会改变内容高度，每次渲染后复测
  useLayoutEffect(measure)
  // 视口尺寸变化同样改变高度
  useEffect(() => {
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [measure])

  // 初始定位到栏底，保持底部图标不动，向上滑动揭示被裁的顶部图标
  useEffect(() => {
    if (!scrollable) return
    const el = toolbarRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [scrollable])

  return { toolbarRef, scrollable }
}
