/**
 * 角色独立窗口（/room/:roomId/live2d-window）：把角色放进桌面透明小窗
 * 走 join-room-panel 轻量加入，只为让 live2d-request / 表情动作通过在房判定
 * 以 surface="window" 只读渲染名册角色；鼠标进出转发给外壳控制工具条
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Button } from '@/components/ui/Button'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { Text } from '@/components/ui/Typography'
import { useSocket } from '@/hooks/useSocket'
import { t } from '@/i18n'
import { RoomLive2DHost } from '@/modules/live2d'

type JoinState = 'connecting' | 'ready' | 'closed' | 'error'
interface JoinView {
  roomId: string
  state: JoinState
  error: string
}

export default function Live2DWindowPage() {
  const { roomId = '' } = useParams<{ roomId: string }>()
  const { socket } = useSocket()
  // 加入视图与房间绑定：切换房间首帧不回显上一房间的 ready 视图
  const [joinView, setJoinView] = useState<JoinView>(() => ({
    roomId,
    state: 'connecting',
    error: '',
  }))
  const joinState: JoinState =
    joinView.roomId === roomId ? joinView.state : 'connecting'
  const errorMsg = joinView.roomId === roomId ? joinView.error : ''
  const updateJoinView = useCallback(
    (targetRoom: string, patch: Partial<Pick<JoinView, 'state' | 'error'>>) => {
      setJoinView((prev) => ({
        roomId: targetRoom,
        state:
          patch.state ??
          (prev.roomId === targetRoom ? prev.state : 'connecting'),
        error: patch.error ?? (prev.roomId === targetRoom ? prev.error : ''),
      }))
    },
    []
  )
  const roomIdRef = useRef(roomId)
  // eslint-disable-next-line react-hooks/refs -- 迟到 ack 校验需同步读取最新房间号
  roomIdRef.current = roomId

  /** 被桌面壳用 iframe 嵌着时才有外壳可通知（浏览器弹窗里 parent === self） */
  const embedded = window.parent !== window

  // 面板是只读附加连接：不走密码/审批，只校验当前连接能否读房间
  const attemptJoin = useCallback(() => {
    if (!socket || !roomId) return
    const targetRoom = roomId
    socket.emit(
      'join-room-panel',
      { roomId: targetRoom },
      (response: { success: boolean; code?: string; message?: string }) => {
        // 切房后旧房间的迟到 ack 直接丢弃
        if (roomIdRef.current !== targetRoom) return
        if (response.success) {
          updateJoinView(targetRoom, { state: 'ready', error: '' })
          return
        }
        if (response.message === '房间已关闭') {
          updateJoinView(targetRoom, { state: 'closed' })
          return
        }
        updateJoinView(targetRoom, {
          state: 'error',
          error: response.message ?? t('加入失败'),
        })
      }
    )
  }, [socket, roomId, updateJoinView])

  // 未连接时等 connect，最多重试 10 次
  useEffect(() => {
    if (!socket || !roomId) return undefined
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 切房或重试先回到连接态再发起加入
    updateJoinView(roomId, { state: 'connecting', error: '' })
    let retries = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false

    const tryJoin = () => {
      if (cancelled) return
      if (socket.connected) {
        attemptJoin()
      } else if (retries < 10) {
        retries++
        retryTimer = setTimeout(tryJoin, 500)
      } else {
        updateJoinView(roomId, {
          state: 'error',
          error: t('连接服务器超时,请刷新重试'),
        })
      }
    }
    tryJoin()

    const onReconnect = () => attemptJoin()
    socket.on('connect', onReconnect)
    return () => {
      cancelled = true
      socket.off('connect', onReconnect)
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [socket, roomId, attemptJoin, updateJoinView])

  // 房间关闭：停在关闭态，用户可自行关窗
  useEffect(() => {
    if (!socket || !roomId || joinState !== 'ready') return undefined
    const onRoomClosed = (data: { roomId: string }) => {
      if (data.roomId === roomId) updateJoinView(roomId, { state: 'closed' })
    }
    socket.on('room-closed', onRoomClosed)
    return () => {
      socket.off('room-closed', onRoomClosed)
    }
  }, [socket, roomId, joinState, updateJoinView])

  // 屏蔽右键菜单：窗口里只有角色
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => event.preventDefault()
    window.addEventListener('contextmenu', onContextMenu)
    return () => window.removeEventListener('contextmenu', onContextMenu)
  }, [])

  // 鼠标进出通知外壳，限频 1s
  useEffect(() => {
    if (!embedded) return undefined
    let lastSent = 0
    const post = (hover: boolean) => {
      try {
        window.parent.postMessage(
          { type: 'zviewer:live2d-pointer', hover },
          '*'
        )
      } catch {
        // 外壳未就绪，忽略
      }
    }
    const onMove = () => {
      const now = Date.now()
      if (now - lastSent < 1000) return
      lastSent = now
      post(true)
    }
    const onLeave = () => post(false)
    window.addEventListener('pointermove', onMove)
    document.addEventListener('pointerleave', onLeave)
    window.addEventListener('blur', onLeave)
    return () => {
      window.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('blur', onLeave)
    }
  }, [embedded])

  if (joinState === 'ready' && socket && roomId) {
    return (
      <RoomLive2DHost
        roomId={roomId}
        socket={socket}
        // 按观众口径渲染：房主关闭对观众显示时本窗口也为空，与房间页观众视角一致
        isHost={false}
        surface="window"
      />
    )
  }

  // 未就绪时套玻璃卡：桌面壳整窗透明，裸文字会飘在桌面上
  return (
    <div className="flex h-[100dvh] items-center justify-center p-4">
      <div className="glass-card flex w-full max-w-sm flex-col items-center gap-3 px-5 py-6 text-center">
        {joinState === 'connecting' ? (
          <LoadingLine
            text={t('正在加入房间…')}
            spinnerClassName="h-6 w-6 text-[var(--md-sys-color-primary)]"
            className="h-auto"
          />
        ) : joinState === 'closed' ? (
          <Text type="secondary" className="text-sm">
            {t('房间已关闭,可关闭此窗口')}
          </Text>
        ) : (
          <>
            <Text className="text-sm">{errorMsg || t('加入失败')}</Text>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                updateJoinView(roomId, { state: 'connecting', error: '' })
                attemptJoin()
              }}
            >
              {t('重试')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
