/**
 * 观众同步编排：组合 useViewerStateSync、usePlaybackStateRequest 与 useServerHeartbeat
 * 服务器每 2s 广播 sync-heartbeat(source='server')，观众进度校正在 useServerHeartbeat 内完成
 * 共享 lastAppliedSourceUrlRef，避免同 sourceUrl 的 state 被误判为源变化而重复 attach
 */
import { useRef } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import type { WatchTogetherState } from '../types'
import type { SeekToResult } from '../services'
import { useViewerStateSync } from './useViewerStateSync'
import {
  useServerHeartbeat,
  usePlaybackStateRequest,
} from '@/modules/playback-memory'

export interface UseViewerSyncOptions {
  roomId: string
  isHostRef: MutableRefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
  suppressEventsRef: MutableRefObject<boolean>
  setWatchTogether: (state: WatchTogetherState) => void
  applySourceToVideo: (
    video: HTMLVideoElement,
    state: WatchTogetherState,
    startTime?: number,
    blobs?: { videoBlob: Blob; audioBlob: Blob }
  ) => Promise<void>
  /** 当前播放状态（用于服务器心跳的 URL 过期检测） */
  watchTogether: WatchTogetherState
  /** seek 到目标时间（MSE 流不重建 MediaSource，由 useVideoSource 提供） */
  seekTo: (video: HTMLVideoElement, targetTime: number) => Promise<SeekToResult>
  /** MSE seek 失败时调用（如 video.error），用 forceReload 重新加载 */
  reloadVideo: (video: HTMLVideoElement) => Promise<void>
}

export type UseViewerSyncReturn = void

export function useViewerSync({
  roomId,
  isHostRef,
  videoRef,
  suppressEventsRef,
  setWatchTogether,
  applySourceToVideo,
  watchTogether,
  seekTo,
  reloadVideo,
}: UseViewerSyncOptions): UseViewerSyncReturn {
  // 共享 ref：attach 开始前写入，useViewerStateSync 读取
  // 避免并发触发第二个 attach（两个 attach 互相 reset 会黑屏）
  const lastAppliedSourceUrlRef = useRef<string | null>(null)
  // 观众应用代际：watch-together-state 与初始 request-state 共用，最新开始的流程胜出
  const applyTokenRef = useRef(0)

  useViewerStateSync({
    roomId,
    isHostRef,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
    applySourceToVideo,
    seekTo,
    reloadVideo,
    lastAppliedSourceUrlRef,
    applyTokenRef,
  })

  usePlaybackStateRequest({
    roomId,
    isHostRef,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
    applySourceToVideo,
    lastAppliedSourceUrlRef,
    applyTokenRef,
  })

  useServerHeartbeat({
    roomId,
    isHostRef,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
    watchTogether,
    seekTo,
    reloadVideo,
  })
}
