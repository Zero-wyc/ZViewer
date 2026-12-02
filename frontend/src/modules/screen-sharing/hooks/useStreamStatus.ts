import { useEffect } from 'react'
import type { Socket } from 'socket.io-client'
import { useRoomStore, type StreamStatus } from '@/store/roomStore'

export type { StreamStatus }

/**
 * 订阅 stream-status 事件并同步推流状态到 roomStore，房主与观众行为一致
 */
export function useStreamStatus(
  socket: Socket | null,
  roomId: string
): StreamStatus {
  const streamStatus = useRoomStore((state) => state.streamStatus)
  const setStreamStatus = useRoomStore((state) => state.setStreamStatus)

  useEffect(() => {
    if (!socket || !roomId) return
    const handleStreamStatus = (payload: {
      roomId: string
      status: 'live' | 'offline'
    }) => {
      if (payload.roomId !== roomId) return
      setStreamStatus(payload.status)
    }
    socket.on('stream-status', handleStreamStatus)
    return () => {
      socket.off('stream-status', handleStreamStatus)
    }
  }, [socket, roomId, setStreamStatus])

  return streamStatus
}
