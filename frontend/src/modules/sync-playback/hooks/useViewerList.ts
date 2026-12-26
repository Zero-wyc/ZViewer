import { useEffect } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { useRoomStore, type Viewer } from '@/store/roomStore'
import { useAuthStore } from '@/store/authStore'
import { message } from '@/components/ui/message'
import { t } from '@/i18n'
import type {
  ViewerJoinedPayload,
  ViewerLeftPayload,
  ViewerRenamedPayload,
} from '../types'
import { SOCKET_EVENT } from '../constants'

export type UseViewerListOptions = Record<string, never>

export type UseViewerListReturn = void

/**
 * 观众在线列表：监听 viewer-joined/left/renamed 与房管变更，并用全量快照修复漏事件与旧 socket 身份
 * 挂在 RoomPage，覆盖所有房间模式
 */
export function useViewerList(roomId?: string): UseViewerListReturn {
  const { socket } = useSocket()

  useEffect(() => {
    if (!socket || !roomId) return
    let active = true
    let requestPending = false
    let membershipRevision = 0
    // 进房前不拉快照：get-room-members 会 403；进房时后端会主动推送 room-members
    let joined = false
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null

    interface MembersSnapshot {
      roomId: string
      viewers: Viewer[]
      moderators: number[]
      mutedViewerIds: number[]
    }
    const clearFallback = () => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
    }
    const applySnapshot = (payload: MembersSnapshot) => {
      if (
        !active ||
        payload?.roomId !== roomId ||
        !Array.isArray(payload.viewers) ||
        !Array.isArray(payload.moderators) ||
        !Array.isArray(payload.mutedViewerIds)
      )
        return
      joined = true
      clearFallback()
      const store = useRoomStore.getState()
      store.setMutedViewerIds(payload.mutedViewerIds)
      store.setViewers(payload.viewers)
      store.setModerators(payload.moderators)
    }
    const requestSnapshot = () => {
      if (!socket.connected || requestPending) return
      requestPending = true
      const socketId = socket.id
      const revision = membershipRevision
      socket
        .timeout(5000)
        .emit(
          'get-room-members',
          { roomId },
          (
            error: Error | null,
            response?: { success: boolean; data?: MembersSnapshot }
          ) => {
            requestPending = false
            if (
              !active ||
              error ||
              socket.id !== socketId ||
              revision !== membershipRevision ||
              !response?.success ||
              !response.data
            )
              return
            applySnapshot(response.data)
          }
        )
    }

    // 进房后后端会推 room-members；若被旧服务端省略或推送早于监听，1s 后兜底拉一次
    const scheduleSnapshotFallback = () => {
      clearFallback()
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null
        if (active && joined) requestSnapshot()
      }, 1000)
    }

    const handleViewerJoined = (payload: ViewerJoinedPayload) => {
      if (!payload?.viewerSocketId) return
      if (payload.roomId && payload.roomId !== roomId) return
      membershipRevision++
      useRoomStore.getState().addViewer({
        socketId: payload.viewerSocketId,
        userId: payload.userId,
        guestId: payload.guestId,
        username: payload.username,
        role: payload.role,
      })
    }
    const handleViewerLeft = (payload: ViewerLeftPayload) => {
      if (!payload?.viewerSocketId) return
      if (payload.roomId && payload.roomId !== roomId) return
      membershipRevision++
      useRoomStore.getState().removeViewer(payload.viewerSocketId)
    }
    const handleModeratorsChanged = (payload: {
      roomId: string
      moderators: number[]
      guestModerators?: string[]
    }) => {
      if (payload?.roomId !== roomId || !Array.isArray(payload.moderators))
        return
      membershipRevision++
      const store = useRoomStore.getState()
      // 游客房管按 socketId 同步（登录房管沿用 userId 列表）
      store.setGuestModerators(
        Array.isArray(payload.guestModerators) ? payload.guestModerators : []
      )
      const userId = Number(useAuthStore.getState().user?.id)
      const wasModerator = store.moderators.includes(userId)
      store.setModerators(payload.moderators)
      const isModerator = payload.moderators.includes(userId)
      if (wasModerator !== isModerator) {
        if (isModerator) message.success(t('您已被任命为房管'))
        else message.info(t('您的房管权限已被撤销'))
      }
    }
    const handleViewerRenamed = (payload: ViewerRenamedPayload) => {
      if (!payload?.viewerSocketId || !payload.username) return
      if (payload.roomId && payload.roomId !== roomId) return
      useRoomStore
        .getState()
        .renameViewer(payload.viewerSocketId, payload.username)
    }
    const handleMembers = (payload: MembersSnapshot) => {
      if (payload?.roomId !== roomId) return
      membershipRevision++
      applySnapshot(payload)
    }
    const handleJoinApproved = (payload?: { roomId?: string }) => {
      if (payload?.roomId && payload.roomId !== roomId) return
      joined = true
      scheduleSnapshotFallback()
    }
    const onConnect = () => {
      membershipRevision++
      requestPending = false
      // 重连后 join 流程会重新触发 join-approved 并推送 room-members，这里不提前请求
    }
    const onDisconnect = () => {
      joined = false
      requestPending = false
      clearFallback()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && joined) requestSnapshot()
    }

    socket.on(SOCKET_EVENT.VIEWER_JOINED, handleViewerJoined)
    socket.on(SOCKET_EVENT.VIEWER_LEFT, handleViewerLeft)
    socket.on(SOCKET_EVENT.VIEWER_RENAMED, handleViewerRenamed)
    socket.on('room-members', handleMembers)
    socket.on('moderators-changed', handleModeratorsChanged)
    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('join-approved', handleJoinApproved)
    document.addEventListener('visibilitychange', onVisibility)
    const timer = setInterval(() => {
      if (joined) requestSnapshot()
    }, 30_000)

    return () => {
      active = false
      clearFallback()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      socket.off(SOCKET_EVENT.VIEWER_JOINED, handleViewerJoined)
      socket.off(SOCKET_EVENT.VIEWER_LEFT, handleViewerLeft)
      socket.off(SOCKET_EVENT.VIEWER_RENAMED, handleViewerRenamed)
      socket.off('room-members', handleMembers)
      socket.off('moderators-changed', handleModeratorsChanged)
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('join-approved', handleJoinApproved)
    }
  }, [socket, roomId])
}
