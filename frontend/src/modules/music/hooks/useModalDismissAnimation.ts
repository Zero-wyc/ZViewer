import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 弹窗退出动画中间态：requestClose 置 closing，动画结束再真正 onClose
 * 450ms 兜底计时器：prefers-reduced-motion 下动画被禁用时 onAnimationEnd 不触发
 * requestClose 幂等；open-prop 常驻组件重开时用 resetClose 复位
 */
export function useModalDismissAnimation(onClose: () => void) {
  const [closing, setClosing] = useState(false)
  /** 指向最新 onClose，在 effect 内同步 */
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])
  const requestClose = useCallback(() => setClosing(true), [])
  const resetClose = useCallback(() => setClosing(false), [])
  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(() => onCloseRef.current(), 450)
    return () => window.clearTimeout(timer)
  }, [closing])
  return { closing, requestClose, resetClose }
}
