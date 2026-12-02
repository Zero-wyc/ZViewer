/**
 * 房主同步编排：组合广播、状态请求响应、心跳与 video 事件绑定四个子 hook
 * 返回值只有主动 API，其余子 hook 仅产生副作用
 */
import type { RefObject, MutableRefObject } from 'react'
import type { WatchTogetherState, ControlAction } from '../types'
import { useHostBroadcast } from './useHostBroadcast'
import { useHostStateRequest } from './useHostStateRequest'
import { useHostHeartbeat } from './useHostHeartbeat'
import { useVideoEventBindings } from './useVideoEventBindings'

export interface UseHostSyncOptions {
  roomId: string
  isHostRef: MutableRefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
  suppressEventsRef: MutableRefObject<boolean>
  setWatchTogether: (state: WatchTogetherState) => void
}

export interface UseHostSyncReturn {
  broadcastState: (state: WatchTogetherState) => void
  sendControl: (action: ControlAction, value?: number) => void
  forceSync: () => void
}

export function useHostSync({
  roomId,
  isHostRef,
  videoRef,
  suppressEventsRef,
  setWatchTogether,
}: UseHostSyncOptions): UseHostSyncReturn {
  const { broadcastState, sendControl, forceSync } = useHostBroadcast({
    roomId,
    isHostRef,
    videoRef,
  })

  useHostStateRequest({ roomId, isHostRef, videoRef })
  useHostHeartbeat({ roomId, isHostRef, videoRef, suppressEventsRef })
  useVideoEventBindings({
    isHostRef,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
    broadcastState,
    sendControl,
  })

  return { broadcastState, sendControl, forceSync }
}
