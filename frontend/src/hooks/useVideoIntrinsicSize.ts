import { useEffect, useState } from 'react'

export interface VideoIntrinsicSize {
  width: number
  height: number
}

/**
 * 监听 video 的 videoWidth / videoHeight，切清晰度或轨道变化时同步
 * 元数据就绪前两者为 0，此时返回 null
 */
export function useVideoIntrinsicSize(
  video: HTMLVideoElement | null
): VideoIntrinsicSize | null {
  const [size, setSize] = useState<VideoIntrinsicSize | null>(() => {
    if (!video) return null
    const w = video.videoWidth
    const h = video.videoHeight
    return w > 0 && h > 0 ? { width: w, height: h } : null
  })

  // size 是 video 固有尺寸的同步映射，该规则误报
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!video) {
      setSize(null)
      return
    }

    const update = () => {
      const w = video.videoWidth
      const h = video.videoHeight
      setSize((prev) => {
        if (w > 0 && h > 0) {
          if (prev && prev.width === w && prev.height === h) return prev
          return { width: w, height: h }
        }
        return prev
      })
    }

    // 初始同步一次，事件触发前尺寸可能已就绪
    update()

    // loadedmetadata 首次拿到尺寸，resize 在清晰度或轨道切换后触发
    video.addEventListener('loadedmetadata', update)
    video.addEventListener('resize', update)
    // 部分浏览器在 buffer 切换后不触发 resize
    video.addEventListener('canplay', update)

    return () => {
      video.removeEventListener('loadedmetadata', update)
      video.removeEventListener('resize', update)
      video.removeEventListener('canplay', update)
    }
  }, [video])
  /* eslint-enable react-hooks/set-state-in-effect */

  return size
}
