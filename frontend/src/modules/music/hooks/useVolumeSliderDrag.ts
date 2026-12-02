import { useCallback, useRef, useState } from 'react'

/**
 * 音量滑块拖拽（播放卡 / 顶栏共用）：拖动即时跟手，松手后由消费端 0.3s 平滑补间
 * 拖动期间锁页面滚动并阻断文本选择；仅本地生效，不参与房间同步
 */
export function useVolumeSliderDrag(setVolume: (v: number) => void) {
  const volumeTrackRef = useRef<HTMLDivElement>(null)
  const [volumeDragging, setVolumeDragging] = useState(false)

  const handleVolumePointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setVolumeDragging(true)
      // 拖动期间禁滚动，恢复时还原原 overflow
      const prevOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      const compute = (clientX: number) => {
        const el = volumeTrackRef.current
        if (!el) return
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0) return
        const ratio = Math.min(
          1,
          Math.max(0, (clientX - rect.left) / rect.width)
        )
        setVolume(ratio)
      }
      compute(e.clientX)
      const handleMove = (ev: PointerEvent) => {
        // 挂 window 的 pointermove 阻断拖出滑条后的文本选择
        ev.preventDefault()
        compute(ev.clientX)
      }
      const handleUp = () => {
        window.removeEventListener('pointermove', handleMove)
        window.removeEventListener('pointerup', handleUp)
        window.removeEventListener('pointercancel', handleUp)
        document.body.style.overflow = prevOverflow
        setVolumeDragging(false)
      }
      window.addEventListener('pointermove', handleMove)
      window.addEventListener('pointerup', handleUp)
      window.addEventListener('pointercancel', handleUp)
    },
    [setVolume]
  )

  return { volumeTrackRef, volumeDragging, handleVolumePointerDown }
}
