/**
 * 角色独立窗口（/room/:roomId/live2d-window）：把角色放进桌面透明小窗
 * 走 join-room-panel 轻量加入，只为让 live2d-request / 表情动作通过在房判定
 * 以 surface="window" 只读渲染名册角色；鼠标进出转发给外壳控制工具条
 */
import { useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { Text } from '@/components/ui/Typography'
import { useSocket } from '@/hooks/useSocket'
import { t } from '@/i18n'
import { RoomLive2DHost } from '@/modules/live2d'

type JoinState = 'connecting' | 'ready' | 'need-password' | 'closed' | 'error'

export default function Live2DWindowPage() {
  const { roomId = '' } = useParams<{ roomId: string }>()
  const { socket } = useSocket()
  const [joinState, setJoinState] = useState<JoinState>('connecting')
  const [errorMsg, setErrorMsg] = useState('')
  const [password, setPassword] = useState('')

  /** 被桌面壳用 iframe 嵌着时才有外壳可通知（浏览器弹窗里 parent === self） */
  const embedded = window.parent !== window

  const attemptJoin = useCallback(
    (pwd?: string) => {
      if (!socket || !roomId) return
      socket.emit(
        'join-room-panel',
        { roomId, password: pwd },
        (response: { success: boolean; code?: string; message?: string }) => {
          if (response.success) {
            setJoinState('ready')
            return
          }
          if (response.code === 'NEED_PASSWORD') {
            setJoinState('need-password')
            return
          }
          if (response.message === '房间已关闭') {
            setJoinState('closed')
            return
          }
          setJoinState('error')
          setErrorMsg(response.message ?? t('加入失败'))
        }
      )
    },
    [socket, roomId]
  )

  // 未连接时等 connect，最多重试 10 次
  useEffect(() => {
    if (!socket || !roomId) return undefined
    let retries = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null

    const tryJoin = () => {
      if (socket.connected) {
        attemptJoin()
      } else if (retries < 10) {
        retries++
        retryTimer = setTimeout(tryJoin, 500)
      } else {
        setJoinState('error')
        setErrorMsg(t('连接服务器超时,请刷新重试'))
      }
    }
    tryJoin()

    const onReconnect = () => attemptJoin()
    socket.on('connect', onReconnect)
    return () => {
      socket.off('connect', onReconnect)
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [socket, roomId, attemptJoin])

  // 房间关闭：停在关闭态，用户可自行关窗
  useEffect(() => {
    if (!socket || !roomId || joinState !== 'ready') return undefined
    const onRoomClosed = (data: { roomId: string }) => {
      if (data.roomId === roomId) setJoinState('closed')
    }
    socket.on('room-closed', onRoomClosed)
    return () => {
      socket.off('room-closed', onRoomClosed)
    }
  }, [socket, roomId, joinState])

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
        ) : joinState === 'need-password' ? (
          <>
            <Text className="text-sm font-medium">{t('该房间已设密码')}</Text>
            <div className="flex w-full max-w-xs flex-col gap-2">
              <Input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('房间密码')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && password) attemptJoin(password)
                }}
              />
              <Button
                variant="primary"
                block
                disabled={!password}
                onClick={() => attemptJoin(password)}
              >
                {t('加入')}
              </Button>
            </div>
          </>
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
                setJoinState('connecting')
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
