/** 观众端分发器：按 roomMode 与 shareMethod 分发到不同页面，并负责加入流程与未加入时的 UI */
import { useState } from 'react'
import { useParams, useNavigate, useLocation } from 'react-router-dom'
import { message } from '@/components/ui/message'
import { useSocket } from '@/hooks/useSocket'
import { useRoomStore } from '@/store/roomStore'
import { useAuthStore } from '@/store/authStore'
import {
  useSystemSettingsStore,
  canRoomViewerPerform,
} from '@/store/systemSettingsStore'
import { Spinner } from '@/components/ui/Spinner'
import { Text } from '@/components/ui/Typography'
import { CommentPanel } from '@/components/CommentPanel'
import { WatchTogetherPanel } from '@/modules/room/watch-together/WatchTogetherPanel'
import { usePlayerRemountKey } from '@/modules/room/watch-together/usePlayerRemountKey'
import { RoomLayout } from '@/modules/room/components/RoomLayout'
import { RoomInfoPanel } from '@/modules/room/components/RoomInfoPanel'
import { MovieListPanel } from '@/modules/room/components/MovieListPanel'
import { MoviePushPanel } from '@/modules/room/components/MoviePushPanel'
import { MusicAppShell, MusicPlayerProvider } from '@/modules/music'
import { canRequestMovie } from '@/store/moviePermission'
import { useJoinRoom } from '../hooks/useJoinRoom'
import { useStreamStatus } from '../hooks/useStreamStatus'
import { useShareMethod } from '../hooks/useShareMethod'
import { JoinRoomForm } from './JoinRoomForm'
import StreamPushViewer from './StreamPushViewer'
import WebrtcWatchPage from './WebrtcWatchPage'
import type { JoinFormValues } from '../types'
import { t } from '@/i18n'

function WatchPage() {
  const { roomId } = useParams<{ roomId?: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const { socket, connected } = useSocket()
  // 点片权限由 RoomPage 统一拉取/订阅，避免每个观众进房打两次权限接口

  // 从列表进入且房间有密码时不自动加入，避免空密码触发密码错误
  const navState = location.state as {
    fromList?: boolean
    hasPassword?: boolean
    name?: string | null
  } | null
  const fromList = navState?.fromList === true
  const listHasPassword = navState?.hasPassword === true
  const listRoomName = navState?.name ?? null

  const [isWebFullscreen, setIsWebFullscreen] = useState(false)

  // PC 由 WebrtcWatchPage 挂载时创建、卸载时清理；room-closed 由 RoomPage 统一处理
  const { joinStatus, roomMode, requestJoin } = useJoinRoom({
    socket,
    roomId,
    connected,
    autoJoin: !(fromList && listHasPassword),
  })

  const streamStatus = useStreamStatus(socket, roomId ?? '')
  const { shareMethod } = useShareMethod(socket, roomId ?? '', false)
  const streamKey = useRoomStore((state) => state.streamKey)
  const exitRoom = useRoomStore((state) => state.exitRoom)
  const moderators = useRoomStore((state) => state.moderators)
  const guestModerators = useRoomStore((state) => state.guestModerators)
  const currentUserId = useAuthStore((state) => state.user?.id)
  const role = useAuthStore((state) => state.user?.role)
  const matrix = useSystemSettingsStore((state) => state.roomPermissionMatrix)
  const username = useAuthStore((state) => state.user?.username)
  // 登录用户按 userId、游客按 socketId 判定房管
  const isModerator =
    (currentUserId != null && moderators.includes(Number(currentUserId))) ||
    (!!socket?.id && guestModerators.includes(socket.id))
  // 仅做 UI 门控，真正的校验在后端 canViewerPerform
  const movieOpts = { isHost: false, isModerator, role }
  const canManageMovie = canRoomViewerPerform(matrix, 'manageMovie', movieOpts)
  // 点片能力：全局矩阵放行或房主单独授权
  const moviePermission = useRoomStore((state) => state.moviePermission)
  // 游客按 guestId 记账，从成员快照里取
  const myGuestId = useRoomStore((state) => {
    const sid = socket?.id
    if (!sid) return undefined
    return state.viewers.find((viewer) => viewer.socketId === sid)?.guestId
  })
  const canAddMovie =
    canRoomViewerPerform(matrix, 'addMovie', movieOpts) ||
    canRequestMovie(moviePermission, {
      isHost: false,
      isModerator,
      canManageMovie,
      userId: currentUserId == null ? 0 : Number(currentUserId),
      guestId: myGuestId,
    })
  const canManageQueue = canRoomViewerPerform(matrix, 'musicQueue', movieOpts)

  // 切换影片时重挂载播放器，彻底清理跨引擎状态
  const playerRemountKey = usePlayerRemountKey()

  // 一起听底板无返回按钮，退出入口在全局 Header

  if (joinStatus === 'approved' && roomMode === 'watch-together') {
    return (
      <RoomLayout
        isHost={false}
        mainContent={
          <WatchTogetherPanel
            key={playerRemountKey}
            roomId={roomId ?? ''}
            isHost={false}
            isWebFullscreen={isWebFullscreen}
            onToggleWebFullscreen={() => setIsWebFullscreen((prev) => !prev)}
          />
        }
        rightPanel={
          <CommentPanel
            socket={socket}
            roomId={roomId ?? ''}
            commentsOnly={false}
          />
        }
        controls={
          <>
            <RoomInfoPanel roomId={roomId ?? ''} isHost={false} />
            <MovieListPanel isHost={false} canManage={canManageMovie} />
            {canAddMovie && <MoviePushPanel isHost={canAddMovie} />}
          </>
        }
        controlLabels={
          canManageMovie
            ? [t('房间状态'), t('影片列表'), t('添加影片')]
            : [t('房间状态'), t('影片列表')]
        }
        webFullscreen={isWebFullscreen}
      />
    )
  }

  // 一起听默认可用，无需 Beta 开关
  if (joinStatus === 'approved' && roomMode === 'listen-together') {
    return (
      // 不套 RoomLayout，Provider 包裹底板与播放器覆盖层共享音频引擎
      <MusicPlayerProvider
        socket={socket}
        roomId={roomId}
        isHost={false}
        username={username}
      >
        <MusicAppShell
          socket={socket}
          roomId={roomId ?? ''}
          isHost={false}
          username={username}
          // 有队列管理权限才可增删歌曲
          canManage={canManageQueue}
          // 观众只读展示房间模式，切换由房主控制
          roomModeMenu={{ isHost: false }}
        />
      </MusicPlayerProvider>
    )
  }

  if (
    joinStatus === 'approved' &&
    roomMode === 'screen-share' &&
    shareMethod === 'stream-push'
  ) {
    return (
      <StreamPushViewer
        roomId={roomId ?? ''}
        streamKey={streamKey ?? roomId ?? ''}
        streamStatus={streamStatus}
      />
    )
  }

  if (
    joinStatus === 'approved' &&
    roomMode === 'screen-share' &&
    shareMethod === 'webrtc'
  ) {
    return <WebrtcWatchPage roomId={roomId ?? ''} />
  }

  // 未加入时按入口来源渲染：列表进入无密码显示加载，有密码显示密码表单，直接访问显示完整表单
  if (
    fromList &&
    !listHasPassword &&
    (joinStatus === 'idle' || joinStatus === 'joining')
  ) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 p-6">
        <Spinner tip={t('正在加入房间...')} size={48} />
        {listRoomName && (
          <Text type="secondary">
            {t('正在加入：{{listRoomName}}', { listRoomName })}
          </Text>
        )}
      </div>
    )
  }

  const handleJoin = (values: JoinFormValues) => {
    if (!values.roomId.trim()) {
      message.warning(t('请输入房间号'))
      return
    }
    const targetRoomId = values.roomId.trim()
    if (targetRoomId !== roomId) {
      navigate(`/room/${targetRoomId}`)
    } else {
      requestJoin(targetRoomId, values.password ?? '')
    }
  }

  return (
    <JoinRoomForm
      initialRoomId={roomId ?? ''}
      joinStatus={joinStatus}
      onSubmit={handleJoin}
      onBack={() => {
        // 观众显式离开：结束服务端会话并退出广播组，而不是等页面关闭
        if (roomId) {
          socket?.emit('leave-room', { roomId }, () => {
            /* ack */
          })
        }
        exitRoom()
        navigate('/')
      }}
      hideRoomId={fromList && listHasPassword}
      roomName={
        fromList && listHasPassword ? (listRoomName ?? undefined) : undefined
      }
      passwordRequired={fromList && listHasPassword}
    />
  )
}

export default WatchPage
