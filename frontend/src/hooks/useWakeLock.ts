import { useEffect } from 'react'
import { setWakeLockEnabled } from '@/utils/wakeLock'

/**
 * 屏幕防息屏：enabled、移动/平板设备、页面可见三者都满足时持有 Wake Lock
 * 条件不满足或卸载时释放
 */
export function useWakeLock(enabled: boolean): void {
  useEffect(() => {
    setWakeLockEnabled(enabled)
    return () => {
      setWakeLockEnabled(false)
    }
  }, [enabled])
}
