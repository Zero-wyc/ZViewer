import { useEffect, useRef } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { useRoomStore } from '@/store/roomStore'
import type { WatchTogetherState, ControlAction } from '../types'
import { SEEK_DEBOUNCE_MS, PLAY_PAUSE_DEBOUNCE_MS } from '../constants'
import { buildStateFromVideo } from '../services'

export interface UseVideoEventBindingsOptions {
  isHostRef: MutableRefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
  suppressEventsRef: MutableRefObject<boolean>
  setWatchTogether: (state: WatchTogetherState) => void
  broadcastState: (state: WatchTogetherState) => void
  sendControl: (action: ControlAction, value?: number) => void
}

export type UseVideoEventBindingsReturn = void

/**
 * 房主 video 事件绑定：play/pause/seeked/ratechange 立即广播控制指令与状态
 * timeupdate 只更新本地 store 的 currentTime 供 UI 显示，不广播；观众进度由离散事件与定时心跳驱动
 * seek 与 play/pause 各有防抖，避免拖动进度条时频繁广播
 */
export function useVideoEventBindings({
  isHostRef,
  videoRef,
  suppressEventsRef,
  setWatchTogether,
  broadcastState,
  sendControl,
}: UseVideoEventBindingsOptions): UseVideoEventBindingsReturn {
  const seekDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const playPauseDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )

  useEffect(() => {
    const video = videoRef.current
    if (!video || !isHostRef.current) return

    /**
     * 构建当前状态并广播，离散事件专用
     * 用 buildStateFromVideo 保证 bufferMode/headers/isPreview 等字段齐全，缺字段会让观众跳过缓冲
     */
    const updateAndBroadcast = (updateStore = true) => {
      if (suppressEventsRef.current) return
      const current = useRoomStore.getState().watchTogether
      const state = buildStateFromVideo(video, current)
      if (updateStore) {
        setWatchTogether(state)
      }
      // 离散事件总是强制广播，跳过节流
      broadcastState(state)
    }

    const handlePlay = () => {
      if (suppressEventsRef.current) return
      if (playPauseDebounceRef.current) {
        clearTimeout(playPauseDebounceRef.current)
      }
      playPauseDebounceRef.current = setTimeout(() => {
        sendControl('play')
        updateAndBroadcast(true)
      }, PLAY_PAUSE_DEBOUNCE_MS)
    }
    const handlePause = () => {
      if (suppressEventsRef.current) return
      if (playPauseDebounceRef.current) {
        clearTimeout(playPauseDebounceRef.current)
      }
      playPauseDebounceRef.current = setTimeout(() => {
        sendControl('pause')
        updateAndBroadcast(true)
      }, PLAY_PAUSE_DEBOUNCE_MS)
    }
    const handleSeeked = () => {
      if (suppressEventsRef.current) return
      // 直播源无进度可对齐，广播 seek 只会让观众在自己时间轴上乱跳
      if (useRoomStore.getState().watchTogether.isLive === true) return
      if (seekDebounceRef.current) {
        clearTimeout(seekDebounceRef.current)
      }
      seekDebounceRef.current = setTimeout(() => {
        sendControl('seek', video.currentTime)
        updateAndBroadcast(true)
      }, SEEK_DEBOUNCE_MS)
    }
    const handleRateChange = () => {
      if (suppressEventsRef.current) return
      if (useRoomStore.getState().watchTogether.isLive === true) return
      sendControl('rate', video.playbackRate)
      updateAndBroadcast(true)
    }
    /** timeupdate 只更新本地 store 的 currentTime 供 UI，不触发广播；观众进度靠离散事件与定时心跳 */
    const handleTimeUpdate = () => {
      if (suppressEventsRef.current) return
      const current = useRoomStore.getState().watchTogether
      // 仅当差异 > 0.1s 才更新，避免无意义的 store 写入
      if (Math.abs(current.currentTime - video.currentTime) > 0.1) {
        setWatchTogether({
          ...current,
          currentTime: video.currentTime,
          isPlaying: !video.paused,
        })
      }
    }

    video.addEventListener('play', handlePlay)
    video.addEventListener('pause', handlePause)
    video.addEventListener('seeked', handleSeeked)
    video.addEventListener('ratechange', handleRateChange)
    video.addEventListener('timeupdate', handleTimeUpdate)

    return () => {
      video.removeEventListener('play', handlePlay)
      video.removeEventListener('pause', handlePause)
      video.removeEventListener('seeked', handleSeeked)
      video.removeEventListener('ratechange', handleRateChange)
      video.removeEventListener('timeupdate', handleTimeUpdate)
      if (seekDebounceRef.current) {
        clearTimeout(seekDebounceRef.current)
      }
      if (playPauseDebounceRef.current) {
        clearTimeout(playPauseDebounceRef.current)
      }
    }
  }, [
    videoRef,
    broadcastState,
    sendControl,
    setWatchTogether,
    suppressEventsRef,
    isHostRef,
  ])
}
