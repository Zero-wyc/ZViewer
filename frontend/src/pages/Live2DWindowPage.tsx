/**
 * 角色独立窗口页（/room/:roomId/live2d-window）。
 *
 * 与评论独立窗口同一套思路，但目标不同：评论窗是"把评论区挪到副屏"，角色窗
 * 是"把角色单独放进一个透明小窗挂在桌面上"。所以这一页只做三件事：
 *
 *   1. **轻量加入**：走 join-room-panel（不占人数位、不做审批，与主窗口并存），
 *      只为让 live2d-request / 表情动作的「在房判定」通过；房间有密码时要在这里
 *      输一次。
 *   2. **只读展示**：把 RoomLive2DHost 以 surface="window" 挂起来——宿主在这个
 *      形态下不声明自己的模型、不上报指针与动捕，只渲染名册里的角色。
 *   3. **让外壳知道鼠标在不在**：桌面壳的窗口是无边框透明的，置顶/关闭工具条
 *      只能靠页面把 pointermove / pointerleave 转发出去（iframe 里拿不到 Wails
 *      运行时，也没有窗口边框可以悬停）。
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

  // socket 连接后发起 join-panel：未连接时等 connect（带重试上限，和评论窗一致）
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

  // 房间关闭：停在关闭态（窗口还挂着，用户可以自己关掉它）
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

  // 右键不要弹 WebView2/浏览器的默认菜单：这个窗口里除了角色什么都没有
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => event.preventDefault()
    window.addEventListener('contextmenu', onContextMenu)
    return () => window.removeEventListener('contextmenu', onContextMenu)
  }, [])

  // 鼠标进出通知外壳：限频 1s（与评论窗同一口径），避免高频 postMessage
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
        // 按观众口径渲染：房主把「对观众显示角色」关掉时，这个窗口也是空的，
        // 与房间页里观众看到的一致（反过来让窗口能看到别人看不见的角色才是 bug）
        isHost={false}
        surface="window"
      />
    )
  }

  // 没就绪时套一张玻璃卡：桌面壳里的窗口是整窗透明的，裸文字会飘在桌面上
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
