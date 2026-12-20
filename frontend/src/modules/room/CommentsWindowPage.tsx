/**
 * 评论独立窗口（/room/:roomId/comments-window）：把评论 / 弹幕面板放到副屏
 * 走 join-room-panel 轻量加入，仅注册 viewer session 供 isInRoom 校验
 * 弹幕先 HTTP 拉快照，再监听 danmaku-tracks-updated / danmaku-meta-updated 增量同步
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { useParams } from 'react-router-dom'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Text } from '@/components/ui/Typography'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { Button } from '@/components/ui/Button'
import { CommentPanel } from '@/components/CommentPanel'
import { message } from '@/components/ui/message'
import { useSocket } from '@/hooks/useSocket'
import { useRoomDisplayName } from './hooks/useRoomDisplayName'
import { useDanmakuStore } from '@/store/danmakuStore'
import { t } from '@/i18n'

type JoinState = 'connecting' | 'ready' | 'closed' | 'error'
interface JoinView {
  roomId: string
  state: JoinState
  error: string
}

export default function CommentsWindowPage() {
  const { roomId = '' } = useParams<{ roomId: string }>()
  const { socket } = useSocket()
  // 独立页面需自己同步房间昵称，否则评论显示账号名
  const { name: roomDisplayName } = useRoomDisplayName(roomId)
  const pushedDisplayNameRef = useRef('')
  useEffect(() => {
    if (!socket || !roomId) return undefined
    const push = (force = false) => {
      if (!roomDisplayName) return
      if (!force && pushedDisplayNameRef.current === roomDisplayName) return
      pushedDisplayNameRef.current = roomDisplayName
      socket.emit('set-display-name', { roomId, name: roomDisplayName })
    }
    push()
    // 重连后 socket.data 重置，需重新同步
    const onConnect = () => push(true)
    socket.on('connect', onConnect)
    return () => {
      socket.off('connect', onConnect)
    }
  }, [socket, roomId, roomDisplayName])
  // 加入视图与房间绑定：切换房间首帧不回显上一房间的 ready 面板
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

  // 桌面壳以 iframe 加载（desktopWindow=1），需透出背景并转发鼠标 / 关闭动作
  const isDesktopWindow =
    new URLSearchParams(window.location.search).get('desktopWindow') === '1'
  // 仅被 iframe 嵌入时启用歌词式行为，手敲参数打开保持普通布局
  const isEmbedded = isDesktopWindow && window.parent !== window
  /** 外壳下发的文字样式与悬停状态；背景透明度由壳控制，卡片底色置空 */
  const [lyricsStyle, setLyricsStyle] = useState<CSSProperties>({})
  const [hovered, setHovered] = useState(false)

  useEffect(() => {
    if (!isEmbedded) return undefined
    const onMessage = (event: MessageEvent) => {
      // 只认父窗口消息，避免其它 iframe 来源
      if (event.source !== window.parent) return
      const data = event.data as {
        type?: string
        color?: string
        shadow?: string
        hover?: boolean
      } | null
      if (!data || typeof data.type !== 'string') return
      if (data.type === 'zviewer:lyrics-style') {
        const color = typeof data.color === 'string' ? data.color : ''
        if (!color) return
        setLyricsStyle({
          '--md-sys-color-on-surface': color,
          '--md-sys-color-on-surface-variant': color,
          // 底色交给外壳透明度滑杆
          '--glass-bg': 'transparent',
          textShadow: data.shadow,
        } as CSSProperties)
        return
      }
      if (data.type === 'zviewer:lyrics-hover') {
        setHovered(data.hover === true)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [isEmbedded])

  useEffect(() => {
    if (!isEmbedded) return undefined
    let lastSent = 0
    const post = (hover: boolean) => {
      try {
        window.parent.postMessage(
          { type: 'zviewer:lyrics-pointer', hover },
          '*'
        )
      } catch {
        // 外壳未就绪，忽略
      }
    }
    // 鼠标移动通知外壳展开工具条（限频 1s），移出则通知外壳倒计时隐藏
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
  }, [isEmbedded])

  const closeWindow = useCallback(() => {
    try {
      window.parent.postMessage({ type: 'zviewer:comments-close' }, '*')
    } catch {
      // 忽略
    }
    // 外壳未响应时 300ms 后关闭窗口
    window.setTimeout(() => window.close(), 300)
  }, [])

  const setDanmakuTracks = useDanmakuStore((state) => state.setTracks)
  const setDanmakuMeta = useDanmakuStore((state) => state.setMeta)

  // 面板是只读附加连接：不走密码/审批，只校验当前会话能否读房间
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
    if (!socket || !roomId) return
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

  // 房间关闭：提示并停在关闭态
  useEffect(() => {
    if (!socket || !roomId || joinState !== 'ready') return
    const handleRoomClosed = (data: { roomId: string }) => {
      if (data.roomId === roomId) {
        updateJoinView(roomId, { state: 'closed' })
        message.warning(t('房间 {{roomId}} 已关闭', { roomId }))
      }
    }
    socket.on('room-closed', handleRoomClosed)
    return () => {
      socket.off('room-closed', handleRoomClosed)
    }
  }, [socket, roomId, joinState, updateJoinView])

  // 弹幕数据：HTTP 快照 + socket 增量
  useEffect(() => {
    if (joinState !== 'ready' || !roomId) return
    void useDanmakuStore.getState().loadTracks(roomId)
    void useDanmakuStore.getState().loadMeta(roomId)

    const handleTracksUpdated = (data: {
      roomId: string
      tracks: Parameters<typeof setDanmakuTracks>[0]
    }) => {
      if (data.roomId === roomId) setDanmakuTracks(data.tracks)
    }
    const handleMetaUpdated = (data: {
      roomId: string
      meta: Parameters<typeof setDanmakuMeta>[0]
    }) => {
      if (data.roomId === roomId) setDanmakuMeta(data.meta)
    }

    socket?.on('danmaku-tracks-updated', handleTracksUpdated)
    socket?.on('danmaku-meta-updated', handleMetaUpdated)
    return () => {
      socket?.off('danmaku-tracks-updated', handleTracksUpdated)
      socket?.off('danmaku-meta-updated', handleMetaUpdated)
    }
  }, [joinState, roomId, socket, setDanmakuTracks, setDanmakuMeta])

  return (
    <div
      className={cn(
        'relative flex h-[100dvh] flex-col overflow-hidden',
        isDesktopWindow
          ? 'bg-transparent'
          : 'bg-[var(--md-sys-color-surface)] p-2'
      )}
      style={isEmbedded ? lyricsStyle : undefined}
    >
      {/* 独立窗口无系统边框，页面自己提供关闭入口 */}
      {isDesktopWindow && (
        <button
          type="button"
          aria-label={t('关闭')}
          title={t('关闭')}
          onClick={closeWindow}
          className="absolute right-1.5 top-1.5 z-10 flex h-7 w-7 items-center justify-center rounded-full bg-black/40 text-white/90 opacity-60 backdrop-blur-sm transition-opacity hover:opacity-100"
        >
          <X className="h-4 w-4" />
        </button>
      )}
      {joinState === 'ready' && socket && roomId ? (
        <div className="flex min-h-0 flex-1 flex-col [&_.glass-card]:h-full [&_.glass-card]:flex-1">
          <CommentPanel
            socket={socket}
            roomId={roomId}
            floating={isEmbedded}
            composerHidden={isEmbedded && !hovered}
          />
        </div>
      ) : joinState === 'connecting' ? (
        <LoadingLine
          text={t('正在加入房间…')}
          spinnerClassName="h-6 w-6 text-[var(--md-sys-color-primary)]"
          className="h-auto flex-1"
        />
      ) : joinState === 'closed' ? (
        <div className="flex flex-1 items-center justify-center">
          <Text type="secondary" className="text-sm">
            {t('房间已关闭,可关闭此窗口')}
          </Text>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2">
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
        </div>
      )}
    </div>
  )
}
