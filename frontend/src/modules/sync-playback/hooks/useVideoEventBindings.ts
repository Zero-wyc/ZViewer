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
  setWatchTogether: (state: Partial<WatchTogetherState>) => void
  sendControl: (action: ControlAction, value?: number) => void
}

export type UseVideoEventBindingsReturn = void

/**
 * 房主 video 事件绑定：play/pause/seeked 发轻量控制指令并更新本地 store；ratechange 只更新本地 store
 * 倍速广播由用户点击倍速菜单的显式入口发送：ratechange 是异步事件，同步 suppressEventsRef 拦不住，
 * 换源/恢复产生的代码改速若经 ratechange 自动广播，会把临时倍速回写进房间基准造成正反馈加速
 * 时间轴变化由 CONTROL 事件同步到观众（后端据此落库），不再重复广播完整 state
 * timeupdate 只更新本地 store 的 currentTime 供 UI 显示，不广播；观众进度由离散事件与定时心跳驱动
 * seek 与 play/pause 各有防抖，避免拖动进度条时频繁广播
 */
export function useVideoEventBindings({
  isHostRef,
  videoRef,
  suppressEventsRef,
  setWatchTogether,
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
     * 更新本地 store（供房主 UI 显示），不广播完整 state
     * 用 buildStateFromVideo 保证 currentTime/isPlaying/playbackRate 与 video 一致
     */
    const updateStore = () => {
      if (!isHostRef.current || suppressEventsRef.current) return
      const current = useRoomStore.getState().watchTogether
      const state = buildStateFromVideo(video, current)
      setWatchTogether(state)
    }

    const handlePlay = () => {
      if (!isHostRef.current || suppressEventsRef.current) return
      if (playPauseDebounceRef.current) {
        clearTimeout(playPauseDebounceRef.current)
      }
      playPauseDebounceRef.current = setTimeout(() => {
        sendControl('play')
        updateStore()
      }, PLAY_PAUSE_DEBOUNCE_MS)
    }
    const handlePause = () => {
      if (!isHostRef.current || suppressEventsRef.current) return
      if (playPauseDebounceRef.current) {
        clearTimeout(playPauseDebounceRef.current)
      }
      playPauseDebounceRef.current = setTimeout(() => {
        sendControl('pause')
        updateStore()
      }, PLAY_PAUSE_DEBOUNCE_MS)
    }
    const handleSeeked = () => {
      if (!isHostRef.current || suppressEventsRef.current) return
      // 直播源无进度可对齐，广播 seek 只会让观众在自己时间轴上乱跳
      if (useRoomStore.getState().watchTogether.isLive === true) return
      if (seekDebounceRef.current) {
        clearTimeout(seekDebounceRef.current)
      }
      seekDebounceRef.current = setTimeout(() => {
        sendControl('seek', video.currentTime)
        updateStore()
      }, SEEK_DEBOUNCE_MS)
    }
    const handleRateChange = () => {
      // 仅同步本地 store 供房主 UI/恢复读取；广播由显式倍速入口负责
      updateStore()
    }
    /** timeupdate 只更新本地 store 的 currentTime 供 UI，不触发广播；观众进度靠离散事件与定时心跳 */
    const handleTimeUpdate = () => {
      if (!isHostRef.current || suppressEventsRef.current) return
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
  }, [videoRef, sendControl, setWatchTogether, suppressEventsRef, isHostRef])
}
