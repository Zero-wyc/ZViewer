/**
 * 媒体查询订阅 hooks
 * 阈值与 Tailwind max-md 一致（767.98px）
 */
import { useEffect, useState } from 'react'

/** 订阅一条媒体查询（返回当前是否命中） */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false
    return window.matchMedia(query).matches
  })

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mql = window.matchMedia(query)
    const update = () => setMatches(mql.matches)
    update()
    // 旧 Safari/Edge 只有 addListener
    if (mql.addEventListener) {
      mql.addEventListener('change', update)
      return () => mql.removeEventListener('change', update)
    }
    mql.addListener(update)
    return () => mql.removeListener(update)
  }, [query])

  return matches
}

/** 窄屏判定（手机竖屏 / 桌面窄窗口）；阈值 = Tailwind max-md 767.98px */
export const MOBILE_QUERY = '(max-width: 767.98px)'

export function useIsMobile(): boolean {
  return useMediaQuery(MOBILE_QUERY)
}

/** 触屏（粗指针）判定：hover 依赖交互的兜底开关 */
export const TOUCH_QUERY = '(pointer: coarse)'

export function useIsTouch(): boolean {
  return useMediaQuery(TOUCH_QUERY)
}

/** 手机竖屏（窄屏 + 竖向）：完整播放器切换上下单列布局 */
export const PORTRAIT_MOBILE_QUERY =
  '(max-width: 767.98px) and (orientation: portrait)'

export function useIsPortraitMobile(): boolean {
  return useMediaQuery(PORTRAIT_MOBILE_QUERY)
}

/**
 * 横屏矮窗口：宽度是横向但高度不足 520px（手机横屏全屏歌词页）
 * 命中时主容器改用紧凑 padding，避免固定 padding 吃掉近 40% 高度
 */
export const LANDSCAPE_SHORT_QUERY =
  '(orientation: landscape) and (max-height: 519.98px)'

export function useIsLandscapeShort(): boolean {
  return useMediaQuery(LANDSCAPE_SHORT_QUERY)
}
