/** 点片权限：房主进房即拉取；观众由 join-approved 载荷直接带入，缺字段时再兜底拉取 */
import { useEffect } from 'react'
import type { Socket } from 'socket.io-client'
import { useRoomStore } from '@/store/roomStore'
import {
  fetchMoviePermission,
  normalizeMoviePermission,
} from '@/store/moviePermission'

export function useRoomMoviePermission(
  socket: Socket | null | undefined,
  roomId: string | undefined,
  isHost = false
) {
  const setMoviePermission = useRoomStore((state) => state.setMoviePermission)

  useEffect(() => {
    if (!roomId) return
    let cancelled = false
    const load = () => {
      void fetchMoviePermission(roomId)
        .then((permission) => {
          if (!cancelled) setMoviePermission(permission)
        })
        .catch((err) => {
          console.warn('[useRoomMoviePermission] 获取点片权限失败:', err)
        })
    }

    // 房主本来就是房间可读身份；观众在审批通过前拉取会 403，等 join-approved 即可
    if (isHost) load()
    if (!socket) {
      return () => {
        cancelled = true
      }
    }

    const handleJoinApproved = (payload?: {
      roomId?: string
      permission?: unknown
    }) => {
      if (!payload || payload.roomId !== roomId) return
      if (payload.permission !== undefined && payload.permission !== null) {
        setMoviePermission(normalizeMoviePermission(payload.permission))
        return
      }
      // 兼容未携带 permission 的旧服务端
      load()
    }
    const handleChanged = (payload?: {
      roomId?: string
      permission?: unknown
    }) => {
      if (!payload || payload.roomId !== roomId) return
      if (!payload.permission) return
      setMoviePermission(normalizeMoviePermission(payload.permission))
    }

    socket.on('join-approved', handleJoinApproved)
    socket.on('movie:permission-changed', handleChanged)
    return () => {
      cancelled = true
      socket.off('join-approved', handleJoinApproved)
      socket.off('movie:permission-changed', handleChanged)
    }
  }, [roomId, setMoviePermission, socket, isHost])
}
