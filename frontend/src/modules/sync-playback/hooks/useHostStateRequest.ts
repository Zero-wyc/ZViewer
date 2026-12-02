import { useEffect } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { useRoomStore } from '@/store/roomStore'
import { SOCKET_EVENT } from '../constants'
import { buildStateFromVideo } from '../services'

export interface UseHostStateRequestOptions {
  roomId: string
  isHostRef: MutableRefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
}

export type UseHostStateRequestReturn = void

/**
 * 响应观众 watch-together-request-state，把 video + store 的最新状态广播给请求方
 * video 尚未完成源恢复时回退 store 状态，避免把观众重置到 00:00
 */
export function useHostStateRequest({
  roomId,
  isHostRef,
  videoRef,
}: UseHostStateRequestOptions): UseHostStateRequestReturn {
  const { socket } = useSocket()

  useEffect(() => {
    if (!socket || !isHostRef.current) return

    const handleRequestState = () => {
      const video = videoRef.current
      const storeState = useRoomStore.getState().watchTogether
      const newState = buildStateFromVideo(video, storeState)
      socket.emit(SOCKET_EVENT.STATE, { roomId, state: newState })
    }

    socket.on(SOCKET_EVENT.REQUEST_STATE, handleRequestState)
    return () => {
      socket.off(SOCKET_EVENT.REQUEST_STATE, handleRequestState)
    }
  }, [socket, roomId, videoRef, isHostRef])
}
