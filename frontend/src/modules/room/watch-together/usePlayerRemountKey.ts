/**
 * 切影片时强制重挂载播放器的 key：跨引擎切换会残留 MSE SourceBuffer/worker/fetch 流。
 * 首次观察到的影片 id 不触发；之后的切换按 id 重挂载，清空 id 不改 key
 */
import { useEffect, useRef, useState } from 'react'
import { useRoomStore } from '@/store/roomStore'

export function usePlayerRemountKey(): string | number {
  const currentMovieId = useRoomStore((s) => s.currentMovieId)
  const [remountKey, setRemountKey] = useState<string | number>('init')
  const prevMovieIdRef = useRef<number | null>(null)

  useEffect(() => {
    if (currentMovieId == null) return
    const prev = prevMovieIdRef.current
    prevMovieIdRef.current = currentMovieId
    // 首次或同一影片不重挂载
    if (prev == null || prev === currentMovieId) return
    setRemountKey(currentMovieId)
  }, [currentMovieId])

  return remountKey
}
