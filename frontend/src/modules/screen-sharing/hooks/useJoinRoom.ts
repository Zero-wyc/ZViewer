import { useCallback, useEffect, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { useRoomStore } from '@/store/roomStore'
import type { RoomMode } from '@/store/roomStore'
import { message } from '@/components/ui/message'
import type {
  JoinStatus,
  JoinApprovedPayload,
  JoinRejectedPayload,
  RoomClosedPayload,
  RoomModeChangedPayload,
  RequestJoinResponse,
} from '../types'
import { t } from '@/i18n'
import { useAuthStore } from '@/store/authStore'
import { ensureRoomDisplayName } from '@/modules/room/lib/displayName'

interface UseJoinRoomOptions {
  socket: Socket | null
  /** 当前 URL 中的 roomId */
  roomId: string | undefined
  /** 是否已连接 */
  connected: boolean
  /** 当 join-approved 且 mode === 'screen-share' 时调用（用于创建 PC） */
  onApprovedScreenShare?: () => void
  /** 当 join-approved 且 mode === 'watch-together' 时调用 */
  onApprovedWatchTogether?: () => void
  /** room-closed 事件回调 */
  onRoomClosed?: (data: RoomClosedPayload) => void
  /** room-mode-changed 事件回调（含切换到 screen-share 时需要创建 PC） */
  onRoomModeChanged?: (data: RoomModeChangedPayload) => void
  /** 房间名称更新回调 */
  onRoomNameUpdated?: (data: { roomId: string; name: string }) => void
  /** 是否在 roomId 变化时自动 requestJoin，默认 true
   *  有密码的房间传 false，等用户输入密码后手动调用，避免空密码触发密码错误 */
  autoJoin?: boolean
}

interface UseJoinRoomResult {
  /** 当前加入状态 */
  joinStatus: JoinStatus
  /** 当前房间模式（由后端返回） */
  roomMode: RoomMode | null
  /** 请求加入房间 */
  requestJoin: (targetRoomId: string, password: string) => void
  /** 手动重置 joinStatus（用于切换房间时清空状态） */
  resetJoinState: () => void
}

/**
 * 观众端加入房间：维护 joinStatus 与 roomMode 状态机，roomId 变化或重连时自动
 * 重新加入，并订阅 join-approved、join-rejected、room-closed、room-name-updated、
 * room-mode-changed
 * 不含 WebRTC 逻辑，相关副作用由调用方在回调中处理
 */
export function useJoinRoom(options: UseJoinRoomOptions): UseJoinRoomResult {
  const {
    socket,
    roomId,
    connected,
    onApprovedScreenShare,
    onApprovedWatchTogether,
    onRoomClosed,
    onRoomModeChanged,
    onRoomNameUpdated,
    autoJoin = true,
  } = options

  const setStoreMode = useRoomStore((state) => state.setMode)
  const setShareMethod = useRoomStore((state) => state.setShareMethod)
  const setStreamKey = useRoomStore((state) => state.setStreamKey)
  const resetRoomStore = useRoomStore((state) => state.reset)

  const [joinStatus, setJoinStatus] = useState<JoinStatus>('idle')
  const [roomMode, setRoomMode] = useState<RoomMode | null>(null)
  const roomModeRef = useRef<RoomMode | null>(null)
  useEffect(() => {
    roomModeRef.current = roomMode
  }, [roomMode])

  const requestedRoomIdRef = useRef<string | null>(null)
  const hasJoinedRef = useRef(false)
  const pendingPasswordRef = useRef<string>('')
  /** ALREADY_IN_ROOM 重试计数：刷新或快速重进时，旧 session 的 socket 在服务端
   *  断开判定有延迟（轮询传输 ping 超时最长约 25s），旧 socket 断开后重试即可成功 */
  const alreadyInRoomRetriesRef = useRef(0)
  /** requestJoin 的 ref 镜像：ALREADY_IN_ROOM 的重试回调需在其 useCallback 内部
   *  再次调用 requestJoin，声明前访问不允许，经 ref 调用最新实现 */
  const requestJoinRef = useRef<
    (targetRoomId: string, password: string) => void
  >(() => {})

  // 用 ref 保存最新回调，避免回调变化导致事件订阅重建
  const callbacksRef = useRef({
    onApprovedScreenShare,
    onApprovedWatchTogether,
    onRoomClosed,
    onRoomModeChanged,
    onRoomNameUpdated,
  })
  useEffect(() => {
    callbacksRef.current = {
      onApprovedScreenShare,
      onApprovedWatchTogether,
      onRoomClosed,
      onRoomModeChanged,
      onRoomNameUpdated,
    }
  }, [
    onApprovedScreenShare,
    onApprovedWatchTogether,
    onRoomClosed,
    onRoomModeChanged,
    onRoomNameUpdated,
  ])

  const resetJoinState = useCallback(() => {
    setJoinStatus('idle')
    setRoomMode(null)
    requestedRoomIdRef.current = null
    hasJoinedRef.current = false
  }, [])

  const requestJoin = useCallback(
    (targetRoomId: string, password: string) => {
      if (!socket || !connected) {
        message.warning(t('Socket 尚未连接，请稍后重试'))
        setJoinStatus('idle')
        return
      }

      hasJoinedRef.current = false
      setJoinStatus('joining')
      // 房间内显示名：登录用户用账号名，游客用「游客XXXX」
      // 随首条 request-join 一起发出，保证第一条 viewer-joined 广播就带正确昵称
      const currentUser = useAuthStore.getState().user
      const displayName = ensureRoomDisplayName(
        targetRoomId,
        currentUser && currentUser.role !== 'guest'
          ? currentUser.username
          : null
      )
      socket.emit(
        'request-join',
        { roomId: targetRoomId, password, name: displayName },
        (response: RequestJoinResponse) => {
          if (response.success) {
            // 加入成功：重置 ALREADY_IN_ROOM 重试计数
            alreadyInRoomRetriesRef.current = 0
            // 后端识别出当前用户是房间 owner 时会恢复房主身份：
            // 写入 sessionStorage 标记后刷新页面，让 RoomPage 以房主身份渲染
            if (response.data?.isHost) {
              try {
                sessionStorage.setItem('zcontrol-host-room', targetRoomId)
              } catch {
                // sessionStorage 不可用时忽略
              }
              message.success(t('已恢复房主身份'))
              window.location.reload()
              return
            }

            // AckResponse 标准格式：mode 在 data 字段内
            const mode = response.data?.mode ?? 'screen-share'
            setRoomMode(mode)
            roomModeRef.current = mode
            setStoreMode(mode)
            // 同步子模式与推流密钥
            if (response.data?.shareMethod) {
              setShareMethod(response.data.shareMethod)
            }
            if (response.data?.streamKey !== undefined) {
              setStreamKey(response.data.streamKey)
            }
            if (mode === 'watch-together' || mode === 'listen-together') {
              if (response.message === '已加入房间') {
                // join-approved 可能先于 ack 到达并已完成提示，这里不再重复弹一次
                const alreadyHandled = hasJoinedRef.current
                hasJoinedRef.current = true
                setJoinStatus('approved')
                if (!alreadyHandled) {
                  message.success(response.message)
                  callbacksRef.current.onApprovedWatchTogether?.()
                }
              } else if (!hasJoinedRef.current) {
                message.info(response.message ?? t('等待房主确认'))
              }
              return
            }
            if (response.message === '已加入房间') {
              const alreadyHandled = hasJoinedRef.current
              hasJoinedRef.current = true
              setJoinStatus('approved')
              if (!alreadyHandled) {
                message.success(response.message)
                callbacksRef.current.onApprovedScreenShare?.()
              }
            } else if (!hasJoinedRef.current) {
              message.info(response.message ?? t('等待分享端确认'))
            }
          } else {
            const isPasswordError = response.message === '密码错误'
            if (isPasswordError) {
              setJoinStatus('password-required')
              requestedRoomIdRef.current = null
              message.error(t('密码错误，请重新输入'))
            } else if (response.code === 'ALREADY_IN_ROOM') {
              // 同一账户旧 session 的 socket 尚未被服务端判定断开（刷新或快速重进时
              // 轮询传输的断开检测有延迟），延迟重试而非立刻回主页；旧 socket 断开后
              // session 即清理，通常 1~2s 内重试成功。重试耗尽才视为多标签页场景
              alreadyInRoomRetriesRef.current += 1
              if (alreadyInRoomRetriesRef.current <= 3) {
                message.info(t('检测到账户已在房间内，正在重新加入…'))
                const retryRoomId = targetRoomId
                const retryPassword = password
                setTimeout(() => {
                  requestedRoomIdRef.current = null
                  requestJoinRef.current(retryRoomId, retryPassword)
                }, 1500)
                return
              }
              alreadyInRoomRetriesRef.current = 0
              setJoinStatus('rejected')
              message.error(response.message ?? t('该账户已在此房间内'))
              // 延迟导航，让用户看到提示
              setTimeout(() => {
                window.location.href = '/'
              }, 2000)
            } else {
              setJoinStatus('idle')
              message.error(response.message ?? t('加入房间失败'))
            }
          }
        }
      )
    },
    [socket, connected, setStoreMode, setShareMethod, setStreamKey]
  )

  // requestJoin 定义后同步 ref 镜像（ALREADY_IN_ROOM 重试用）
  useEffect(() => {
    requestJoinRef.current = requestJoin
  })

  // roomId 变化时自动加入房间（autoJoin=false 时跳过，等待手动 requestJoin）
  useEffect(() => {
    if (!socket || !connected || !roomId) return
    if (requestedRoomIdRef.current === roomId) return

    // 切换房间时重置 roomStore 与本地状态，避免上一个房间的
    // watchTogether.sourceUrl 与 movies 残留造成短暂黑屏
    if (
      requestedRoomIdRef.current !== null &&
      requestedRoomIdRef.current !== roomId
    ) {
      resetRoomStore()
      hasJoinedRef.current = false
    }
    requestedRoomIdRef.current = roomId
    if (!autoJoin) return
    const password = pendingPasswordRef.current
    pendingPasswordRef.current = ''
    requestJoin(roomId, password)
  }, [socket, connected, roomId, requestJoin, resetRoomStore, autoJoin])

  // 重连后服务端会分配新 socket.id，新 socket 不在任何房间内
  // 重置 requestedRoomIdRef 触发上面的 effect 重新 requestJoin，并重置 hasJoinedRef
  useEffect(() => {
    if (!socket) return
    const handleReconnect = () => {
      console.log('[useJoinRoom] socket reconnected, re-join room:', roomId)
      requestedRoomIdRef.current = null
      hasJoinedRef.current = false
      alreadyInRoomRetriesRef.current = 0
      setJoinStatus('idle')
    }
    socket.on('connect', handleReconnect)
    return () => {
      socket.off('connect', handleReconnect)
    }
  }, [socket, roomId])

  useEffect(() => {
    if (!socket) return

    const handleJoinApproved = (data: JoinApprovedPayload) => {
      if (data.name) {
        // 必须直接写 store：调用方未传 onRoomNameUpdated 时名字会被丢弃，
        // 观众端 RoomInfoPanel 会一直显示「未命名房间」
        useRoomStore.getState().setRoomName(data.name)
        callbacksRef.current.onRoomNameUpdated?.({
          roomId: data.roomId,
          name: data.name,
        })
      }
      const mode = data.mode ?? roomModeRef.current ?? 'screen-share'
      setRoomMode(mode)
      roomModeRef.current = mode
      setStoreMode(mode)
      // 同步子模式与推流密钥
      if (data.shareMethod) {
        setShareMethod(data.shareMethod)
      }
      if (data.streamKey !== undefined) {
        setStreamKey(data.streamKey)
      }
      if (mode === 'watch-together' || mode === 'listen-together') {
        if (hasJoinedRef.current) {
          setJoinStatus('approved')
          return
        }
        hasJoinedRef.current = true
        setJoinStatus('approved')
        message.success(t('已获准加入房间 {{roomId}}', { roomId: data.roomId }))
        callbacksRef.current.onApprovedWatchTogether?.()
        return
      }
      if (hasJoinedRef.current) {
        setJoinStatus('approved')
        return
      }
      hasJoinedRef.current = true
      setJoinStatus('approved')
      message.success(t('已获准加入房间 {{roomId}}', { roomId: data.roomId }))
      callbacksRef.current.onApprovedScreenShare?.()
    }

    const handleJoinRejected = (data: JoinRejectedPayload) => {
      setJoinStatus('rejected')
      message.warning(t('加入房间 {{roomId}} 被拒绝', { roomId: data.roomId }))
    }

    const handleRoomClosed = (data: RoomClosedPayload) => {
      callbacksRef.current.onRoomClosed?.(data)
    }

    const handleRoomNameUpdated = (data: { roomId: string; name: string }) => {
      // 房主改名后实时同步给房间内所有成员
      if (data.roomId === roomId) {
        useRoomStore.getState().setRoomName(data.name)
      }
      callbacksRef.current.onRoomNameUpdated?.(data)
    }

    const handleRoomModeChanged = (data: RoomModeChangedPayload) => {
      setRoomMode(data.mode)
      roomModeRef.current = data.mode
      setStoreMode(data.mode)
      callbacksRef.current.onRoomModeChanged?.(data)
    }

    socket.on('join-approved', handleJoinApproved)
    socket.on('join-rejected', handleJoinRejected)
    socket.on('room-closed', handleRoomClosed)
    socket.on('room-name-updated', handleRoomNameUpdated)
    socket.on('room-mode-changed', handleRoomModeChanged)

    return () => {
      socket.off('join-approved', handleJoinApproved)
      socket.off('join-rejected', handleJoinRejected)
      socket.off('room-closed', handleRoomClosed)
      socket.off('room-name-updated', handleRoomNameUpdated)
      socket.off('room-mode-changed', handleRoomModeChanged)
    }
  }, [socket, roomId, setStoreMode, setShareMethod, setStreamKey])

  return {
    joinStatus,
    roomMode,
    requestJoin,
    resetJoinState,
  }
}
