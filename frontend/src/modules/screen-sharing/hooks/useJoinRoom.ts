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
import { JoinAttemptCoordinator } from '../core/join-attempt'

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

/** 已提交的加入凭据：仅内存保存，用于断线重连后恢复同房间 */
interface RememberedJoin {
  roomId: string
  password: string
}

/**
 * 观众端加入房间状态机
 *
 * 每次 request-join 都是一次带代际（JoinAttempt）的任务：
 * - 切房、卸载、重连、重新提交都会取消旧任务并清理其定时器，必要时向后端发送
 *   cancel-join 撤回待审批申请；
 * - ack 与所有事件回调都校验目标房间与代际，上一房间的迟到响应不会污染当前房间；
 * - 视图状态（joinStatus / roomMode）与所属房间绑定，切房首帧即屏蔽旧房间状态。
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

  // 状态与所属房间绑定：切房首帧直接派生为 idle/null，不等 effect 跑完
  const [joinStatus, setJoinStatus] = useState<JoinStatus>('idle')
  const [roomMode, setRoomMode] = useState<RoomMode | null>(null)
  const [stateRoomId, setStateRoomId] = useState<string | undefined>(roomId)
  const effectiveStatus: JoinStatus =
    stateRoomId === roomId ? joinStatus : 'idle'
  const effectiveMode: RoomMode | null =
    stateRoomId === roomId ? roomMode : null

  const [coordinator] = useState(() => new JoinAttemptCoordinator())

  /** 同步保存最新房间号：事件回调在切房 effect 执行前也按新房间校验 */
  const latestRoomIdRef = useRef<string | undefined>(roomId)
  // eslint-disable-next-line react-hooks/refs -- 事件回调需要同步读取最新房间号，早于切房 effect 清理执行
  latestRoomIdRef.current = roomId

  const socketRef = useRef<Socket | null>(socket)
  useEffect(() => {
    socketRef.current = socket
  }, [socket])

  const roomModeRef = useRef<RoomMode | null>(null)
  const hasJoinedRef = useRef(false)
  const lastRequestRef = useRef<RememberedJoin | null>(null)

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

  /** 所有视图状态写入都带上所属房间，避免旧响应写进新房间 */
  const applyRoomState = useCallback(
    (
      targetRoomId: string | undefined,
      patch: { status?: JoinStatus; mode?: RoomMode | null }
    ) => {
      setStateRoomId(targetRoomId)
      if (patch.status !== undefined) setJoinStatus(patch.status)
      if (patch.mode !== undefined) {
        setRoomMode(patch.mode)
        roomModeRef.current = patch.mode
      }
    },
    []
  )

  /** 取消当前加入任务与其定时器；notifyServer 时撤回后端的待审批申请 */
  const cancelActiveTask = useCallback(
    (notifyServer: boolean) => {
      const attempt = coordinator.cancel()
      if (!attempt) return
      const sock = socketRef.current
      if (notifyServer && sock && sock.connected) {
        sock.emit('cancel-join', { roomId: attempt.roomId })
      }
    },
    [coordinator]
  )

  const requestJoin = useCallback(
    (targetRoomId: string, password: string) => {
      if (targetRoomId !== latestRoomIdRef.current) return
      const sock = socket
      if (!sock || !connected) {
        message.warning(t('Socket 尚未连接，请稍后重试'))
        applyRoomState(targetRoomId, { status: 'idle' })
        return
      }

      // 重新提交前先撤回上一任务（可能是另一房间的待审批），避免重复申请
      cancelActiveTask(true)
      const attempt = coordinator.begin(targetRoomId, password)
      lastRequestRef.current = { roomId: targetRoomId, password }
      hasJoinedRef.current = false
      applyRoomState(targetRoomId, { status: 'joining' })

      const send = () => {
        // 房间内显示名：登录用户用账号名，游客用「游客XXXX」
        // 随首条 request-join 一起发出，保证第一条 viewer-joined 广播就带正确昵称
        const currentUser = useAuthStore.getState().user
        const displayName = ensureRoomDisplayName(
          targetRoomId,
          currentUser && currentUser.role !== 'guest'
            ? currentUser.username
            : null
        )
        sock.emit(
          'request-join',
          {
            roomId: targetRoomId,
            password: attempt.password,
            name: displayName,
          },
          (response: RequestJoinResponse) => {
            if (!coordinator.isActive(attempt, latestRoomIdRef.current)) return

            if (response.success) {
              // 后端识别出当前用户是房间 owner 时会恢复房主身份：
              // 写入 sessionStorage 标记后刷新页面，让 RoomPage 以房主身份渲染
              if (response.data?.isHost) {
                coordinator.finish(attempt)
                try {
                  sessionStorage.setItem('zcontrol-host-room', targetRoomId)
                } catch {
                  // sessionStorage 不可用时忽略
                }
                message.success(t('已恢复房主身份'))
                window.location.reload()
                return
              }

              const mode = response.data?.mode ?? 'screen-share'
              applyRoomState(targetRoomId, { mode })
              setStoreMode(mode)
              if (response.data?.shareMethod) {
                setShareMethod(response.data.shareMethod)
              }
              if (response.data?.streamKey !== undefined) {
                setStreamKey(response.data.streamKey)
              }

              if (response.message === '已加入房间') {
                coordinator.finish(attempt)
                hasJoinedRef.current = true
                applyRoomState(targetRoomId, { status: 'approved' })
                message.success(response.message)
                if (mode === 'watch-together' || mode === 'listen-together') {
                  callbacksRef.current.onApprovedWatchTogether?.()
                } else {
                  callbacksRef.current.onApprovedScreenShare?.()
                }
                return
              }

              // 等待房主审批：保留当前任务，切房/卸载时才能发送 cancel-join
              message.info(
                response.message ??
                  (mode === 'watch-together' || mode === 'listen-together'
                    ? t('等待房主确认')
                    : t('等待分享端确认'))
              )
              return
            }

            if (response.message === '密码错误') {
              coordinator.finish(attempt)
              lastRequestRef.current = null
              applyRoomState(targetRoomId, { status: 'password-required' })
              message.error(t('密码错误，请重新输入'))
              return
            }

            if (response.code === 'ALREADY_IN_ROOM') {
              // 同一账户旧 session 的 socket 尚未被服务端判定断开（刷新或快速重进时
              // 轮询传输的断开检测有延迟），延迟重试而非立刻回主页；旧 socket 断开后
              // session 即清理，通常 1~2s 内重试成功。重试耗尽才视为多标签页场景
              const scheduled = coordinator.scheduleRetry(attempt, 1500, () => {
                if (latestRoomIdRef.current !== targetRoomId) return
                send()
              })
              if (scheduled) {
                message.info(t('检测到账户已在房间内，正在重新加入…'))
                return
              }
              coordinator.finish(attempt)
              applyRoomState(targetRoomId, { status: 'rejected' })
              message.error(response.message ?? t('该账户已在此房间内'))
              // 延迟导航，让用户看到提示；随任务取消自动清理
              coordinator.schedule(attempt, 2000, () => {
                if (latestRoomIdRef.current !== targetRoomId) return
                window.location.href = '/'
              })
              return
            }

            coordinator.finish(attempt)
            applyRoomState(targetRoomId, { status: 'idle' })
            message.error(response.message ?? t('加入房间失败'))
          }
        )
      }

      send()
    },
    [
      socket,
      connected,
      coordinator,
      cancelActiveTask,
      applyRoomState,
      setStoreMode,
      setShareMethod,
      setStreamKey,
    ]
  )

  // roomId 变化：屏蔽旧房间状态并重置房间 store（首次挂载不重置）
  const prevRoomIdRef = useRef<string | undefined>(roomId)
  useEffect(() => {
    if (prevRoomIdRef.current === roomId) return
    const isSwitch = prevRoomIdRef.current !== undefined
    prevRoomIdRef.current = roomId
    if (!isSwitch) return
    hasJoinedRef.current = false
    applyRoomState(roomId, { status: 'idle', mode: null })
    resetRoomStore()
  }, [roomId, applyRoomState, resetRoomStore])

  // 切房 / 更换 socket / 卸载：取消任务、清理定时器并撤回待审批
  useEffect(() => {
    return () => {
      cancelActiveTask(true)
    }
  }, [socket, roomId, cancelActiveTask])

  // 连接断开：取消当前任务（无需通知服务端）并回到未加入态，重连后重新加入
  useEffect(() => {
    if (!socket) return undefined
    const handleDisconnect = () => {
      cancelActiveTask(false)
      hasJoinedRef.current = false
      if (latestRoomIdRef.current) {
        applyRoomState(latestRoomIdRef.current, { status: 'idle' })
      }
    }
    socket.on('disconnect', handleDisconnect)
    return () => {
      socket.off('disconnect', handleDisconnect)
    }
  }, [socket, cancelActiveTask, applyRoomState])

  // roomId 变化 / 重连后自动加入；已手动提交过密码的房间在重连后沿用该密码
  useEffect(() => {
    if (!socket || !connected || !roomId) return
    const remembered = lastRequestRef.current
    const canAutoJoin =
      autoJoin || (remembered !== null && remembered.roomId === roomId)
    if (!canAutoJoin) return
    requestJoin(
      roomId,
      remembered && remembered.roomId === roomId ? remembered.password : ''
    )
  }, [socket, connected, roomId, autoJoin, requestJoin])

  useEffect(() => {
    if (!socket) return undefined

    const handleJoinApproved = (data: JoinApprovedPayload) => {
      if (data.roomId !== latestRoomIdRef.current) return
      const active = coordinator.current
      if (active && active.roomId === data.roomId) {
        coordinator.finish(active)
      }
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
      applyRoomState(data.roomId, { mode })
      setStoreMode(mode)
      if (data.shareMethod) {
        setShareMethod(data.shareMethod)
      }
      if (data.streamKey !== undefined) {
        setStreamKey(data.streamKey)
      }
      if (hasJoinedRef.current) {
        applyRoomState(data.roomId, { status: 'approved' })
        return
      }
      hasJoinedRef.current = true
      applyRoomState(data.roomId, { status: 'approved' })
      message.success(t('已获准加入房间 {{roomId}}', { roomId: data.roomId }))
      if (mode === 'watch-together' || mode === 'listen-together') {
        callbacksRef.current.onApprovedWatchTogether?.()
      } else {
        callbacksRef.current.onApprovedScreenShare?.()
      }
    }

    const handleJoinRejected = (data: JoinRejectedPayload) => {
      if (data.roomId !== latestRoomIdRef.current) return
      const active = coordinator.current
      if (active && active.roomId === data.roomId) {
        coordinator.finish(active)
      }
      hasJoinedRef.current = false
      applyRoomState(data.roomId, { status: 'rejected' })
      message.warning(
        data.message ?? t('加入房间 {{roomId}} 被拒绝', { roomId: data.roomId })
      )
    }

    const handleRoomClosed = (data: RoomClosedPayload) => {
      if (data.roomId !== latestRoomIdRef.current) return
      coordinator.cancel()
      hasJoinedRef.current = false
      applyRoomState(data.roomId, { status: 'closed' })
      callbacksRef.current.onRoomClosed?.(data)
    }

    const handleRoomNameUpdated = (data: { roomId: string; name: string }) => {
      if (data.roomId === latestRoomIdRef.current) {
        useRoomStore.getState().setRoomName(data.name)
      }
      callbacksRef.current.onRoomNameUpdated?.(data)
    }

    const handleRoomModeChanged = (data: RoomModeChangedPayload) => {
      if (data.roomId && data.roomId !== latestRoomIdRef.current) return
      applyRoomState(data.roomId || latestRoomIdRef.current, {
        mode: data.mode,
      })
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
  }, [
    socket,
    coordinator,
    applyRoomState,
    setStoreMode,
    setShareMethod,
    setStreamKey,
  ])

  const resetJoinState = useCallback(() => {
    cancelActiveTask(true)
    lastRequestRef.current = null
    applyRoomState(latestRoomIdRef.current, { status: 'idle', mode: null })
  }, [cancelActiveTask, applyRoomState])

  return {
    joinStatus: effectiveStatus,
    roomMode: effectiveMode,
    requestJoin,
    resetJoinState,
  }
}
