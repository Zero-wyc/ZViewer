import { useEffect } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { useRoomStore } from '@/store/roomStore'
import type { HeartbeatPayload } from '../types'
import { SOCKET_EVENT, HEARTBEAT_INTERVAL_MS } from '../constants'
import { buildStateFromVideo } from '../services'

export interface UseHostHeartbeatOptions {
  roomId: string
  isHostRef: MutableRefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
  /** 事件抑制 ref：suppress 期间不广播心跳 */
  suppressEventsRef: MutableRefObject<boolean>
}

export type UseHostHeartbeatReturn = void

/**
 * 房主心跳：每 HEARTBEAT_INTERVAL_MS（默认 5s）广播一次 host-heartbeat，仅带 currentTime 与 isPlaying
 * 观众不直接消费，由服务端合并进播放记忆基线后以 sync-heartbeat(source='server') 下发
 */
export function useHostHeartbeat({
  roomId,
  isHostRef,
  videoRef,
  suppressEventsRef,
}: UseHostHeartbeatOptions): UseHostHeartbeatReturn {
  const { socket } = useSocket()

  useEffect(() => {
    if (!socket || !isHostRef.current) return

    const intervalId = setInterval(() => {
      // 回调内动态校验：身份变化后旧 interval 不再上报房主心跳
      if (!isHostRef.current) return
      const video = videoRef.current
      const storeState = useRoomStore.getState().watchTogether
      // 心跳只发轻量字段，完整 state 走离散事件与 watch-together-state
      const built = buildStateFromVideo(video, storeState)

      if (suppressEventsRef.current) {
        // suppress 期间仍发带 suppressed 标记的存活心跳，让观众重置「房主离线」计时器
        // 观众收到 suppressed 时不校状态，只更新离线计时
        const alivePayload: HeartbeatPayload = {
          currentTime: built.currentTime,
          isPlaying: built.isPlaying,
          playbackRate: built.playbackRate,
        }
        socket.emit(SOCKET_EVENT.HOST_HEARTBEAT, {
          roomId,
          ...alivePayload,
          suppressed: true,
          clientTs: Date.now(),
        })
        return
      }
      const payload: HeartbeatPayload = {
        currentTime: built.currentTime,
        isPlaying: built.isPlaying,
        playbackRate: built.playbackRate,
      }
      // clientTs：服务端据此补偿传输延迟后再合并进播放记忆基线
      socket.emit(SOCKET_EVENT.HOST_HEARTBEAT, {
        roomId,
        ...payload,
        clientTs: Date.now(),
      })
    }, HEARTBEAT_INTERVAL_MS)

    return () => {
      clearInterval(intervalId)
    }
  }, [socket, roomId, videoRef, isHostRef, suppressEventsRef])
}
