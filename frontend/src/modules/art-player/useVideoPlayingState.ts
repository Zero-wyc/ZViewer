/** 订阅 video 播放状态，供 Portal 到 ArtPlayer 控制栏的组件使用（观众端暂停/继续按钮） */
import { useEffect, useState } from 'react'

export function useVideoPlayingState(video: HTMLVideoElement | null): boolean {
  const [isPlaying, setIsPlaying] = useState(() => !!video && !video.paused)

  useEffect(() => {
    if (!video) return
    const update = () => setIsPlaying(!video.paused)
    update()
    video.addEventListener('play', update)
    video.addEventListener('pause', update)
    return () => {
      video.removeEventListener('play', update)
      video.removeEventListener('pause', update)
    }
  }, [video])

  return isPlaying
}
