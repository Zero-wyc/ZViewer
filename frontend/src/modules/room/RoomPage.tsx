import { usePosterRefresh } from '@/hooks/usePosterRefresh'
import {
  Suspense,
  lazy,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useRoomStore } from '@/store/roomStore'
import { useAuthStore } from '@/store/authStore'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import { useDanmakuStore } from '@/store/danmakuStore'
import { setClientLoggerRoomId } from '@/lib/clientLogger'
import { useSocket } from '@/hooks/useSocket'
import { useViewerList } from '@/modules/sync-playback/hooks/useViewerList'
import { VoiceChatPanel } from '@/modules/voice-chat'
import { TrafficPanel } from '@/modules/room/components/TrafficPanel'
import { RoomPanel } from '@/modules/room/components/RoomPanel'
import { WatchTogetherPanel } from '@/modules/room/watch-together/WatchTogetherPanel'
import { usePlayerRemountKey } from '@/modules/room/watch-together/usePlayerRemountKey'
import { RoomLayout } from '@/modules/room/components/RoomLayout'
import { useRoomModeSwitch } from '@/modules/room/components/useRoomModeSwitch'
import { useRoomMoviePermission } from '@/modules/room/hooks/useRoomMoviePermission'
import { useRoomDisplayName } from '@/modules/room/hooks/useRoomDisplayName'
import { RoomInfoPanel } from '@/modules/room/components/RoomInfoPanel'
import { RoomInfoFab } from '@/modules/room/components/RoomInfoFab'
import { MovieListPanel } from '@/modules/room/components/MovieListPanel'
import { MoviePushPanel } from '@/modules/room/components/MoviePushPanel'
import { CommentPanel } from '@/components/CommentPanel'
import { Spinner } from '@/components/ui/Spinner'
import { message } from '@/components/ui/message'
import {
  SharePage,
  ShareSettingsPanel,
  WatchPage,
} from '@/modules/screen-sharing'
import type { ShareEdgeStats } from '@/modules/screen-sharing/core/edge-stats'
import type { MediaFormat } from '@/lib/mediaFormat'
import { MusicAppShell, MusicPlayerProvider } from '@/modules/music'
import { dispatchRoomMediaTeardown } from '@/lib/mediaTeardown'

// Live2D 宿主按需加载：引擎约 1MB，避免拖重主包
const RoomLive2DHost = lazy(async () => {
  const mod = await import('@/modules/live2d')
  return { default: mod.RoomLive2DHost }
})

import type { RoomMode } from '@/store/roomStore'
import { t } from '@/i18n'

// 房主身份标记，创建房间时写入 sessionStorage；刷新后仍可恢复，URL 不带角色参数
const HOST_ROOM_KEY = 'zcontrol-host-room'

function isHostOfRoom(roomId: string): boolean {
  try {
    return sessionStorage.getItem(HOST_ROOM_KEY) === roomId
  } catch {
    return false
  }
}

function clearHostRoomMark(roomId: string) {
  try {
    if (sessionStorage.getItem(HOST_ROOM_KEY) === roomId) {
      sessionStorage.removeItem(HOST_ROOM_KEY)
    }
  } catch {
    // ignore
  }
}

function RoomPage() {
  const { roomId } = useParams<{ roomId?: string }>()
  usePosterRefresh(roomId)
  const isHost = roomId ? isHostOfRoom(roomId) : false

  // 只控制悬浮按钮是否渲染，不影响已建立的连接与统计
  const showVoiceChatButton = useSystemSettingsStore(
    (state) => state.showVoiceChatButton
  )
  const showTrafficPanel = useSystemSettingsStore(
    (state) => state.showTrafficPanel
  )
  // 角色显示需 Beta 与 live2dEnabled 同时开启；读公开设置，管理员改后需刷新生效
  const live2dEnabled = useSystemSettingsStore((state) => state.live2dEnabled)
  const betaFeaturesEnabled = useSystemSettingsStore(
    (state) => state.betaFeaturesEnabled
  )
  const showRoomCharacter = betaFeaturesEnabled && live2dEnabled

  const storeMode = useRoomStore((state) => state.mode)
  // 共享中才显示共享设置卡片
  const storeIsSharing = useRoomStore((state) => state.isSharing)
  const setMode = useRoomStore((state) => state.setMode)
  const setShareMethod = useRoomStore((state) => state.setShareMethod)
  const setStreamKey = useRoomStore((state) => state.setStreamKey)
  const setRoomId = useRoomStore((state) => state.setRoomId)
  const setRoomName = useRoomStore((state) => state.setRoomName)
  const setActiveRoomId = useRoomStore((state) => state.setActiveRoomId)
  const setRoomSettings = useRoomStore((state) => state.setRoomSettings)
  const resetRoomStore = useRoomStore((state) => state.reset)
  const setDanmakuRoomId = useDanmakuStore((state) => state.setRoomId)
  const loadDanmakuTracks = useDanmakuStore((state) => state.loadTracks)
  const setDanmakuTracks = useDanmakuStore((state) => state.setTracks)
  const loadDanmakuMeta = useDanmakuStore((state) => state.loadMeta)
  const setDanmakuMeta = useDanmakuStore((state) => state.setMeta)

  // 切换影片时重挂载播放器，清理跨引擎残留
  const playerRemountKey = usePlayerRemountKey()

  // 房主刷新/重连恢复时由后端返回的最近一次播放状态
  const [recoveredPlayback, setRecoveredPlayback] = useState<{
    currentTime: number
    isPlaying: boolean
    playbackRate: number
    duration?: number
    sourceUrl?: string
    sourceType?: string
    audioUrl?: string
    format?: MediaFormat
    videoCodec?: string
    audioCodec?: string
    cid?: number
    currentQn?: number
    acceptQuality?: { id: number; label: string; resolution?: string }[]
    currentMovieId?: number
    headers?: Record<string, string>
    updatedAt: number
  } | null>(null)
  // register-host 回调完成后才渲染 WatchTogetherPanel，确保 initialPlayback 已就绪
  const [hostRegistered, setHostRegistered] = useState(false)

  // roomId 变化时重置 store；卸载时保留状态供「回到房间」，真正退出由 exitRoom 清除
  const prevRoomIdRef = useRef(roomId)
  useEffect(() => {
    if (prevRoomIdRef.current !== roomId) {
      resetRoomStore()
      setDanmakuRoomId(roomId ?? null)
      setDanmakuTracks([])
      // 清除上个房间的弹幕辅助数据
      setDanmakuMeta({
        blockKeywords: [],
        deletedLog: [],
        realtimeLog: [],
      })
      setHostRegistered(false)
      setRecoveredPlayback(null)
      prevRoomIdRef.current = roomId
    }
  }, [
    roomId,
    resetRoomStore,
    setDanmakuRoomId,
    setDanmakuTracks,
    setDanmakuMeta,
  ])
  const { socket } = useSocket()
  useViewerList(roomId)
  // 房主直接拉取；观众等 join-approved 再更新，避免审批前 403
  useRoomMoviePermission(socket, roomId, isHost)

  // 补拉一次公开设置，避免启动时拉取失败导致 Beta 功能整段会话不可见
  const fetchSettings = useSystemSettingsStore((state) => state.fetchSettings)
  useEffect(() => {
    void fetchSettings()
  }, [fetchSettings])

  // 状态上移到页面级，RoomLayout 顶栏与音乐顶导航共用同一份切换状态
  const { isModeSwitching, handleSwitchMode } = useRoomModeSwitch(
    socket,
    roomId ?? '',
    isHost
  )
  // 一起听底板无返回按钮，离开入口在全局 Header
  const accountName = useAuthStore((state) => state.user?.username)
  const currentUserId = useAuthStore((state) => state.user?.id)
  const moderators = useRoomStore((state) => state.moderators)
  const guestModerators = useRoomStore((state) => state.guestModerators)
  // 登录用户按 userId、游客按 socketId 判定房管
  const isModerator =
    (currentUserId != null && moderators.includes(Number(currentUserId))) ||
    (!!socket?.id && guestModerators.includes(socket.id))
  // 房间内显示名：登录用户用账号名，游客用随机昵称，可修改并广播
  const { name: roomDisplayName } = useRoomDisplayName(roomId)
  // 语音与音乐面板的 username 入参统一喂昵称
  const username = roomDisplayName || accountName
  const pushedDisplayNameRef = useRef('')
  useEffect(() => {
    if (!roomId || !socket || !roomDisplayName) return
    const push = () => {
      if (pushedDisplayNameRef.current === roomDisplayName) return
      pushedDisplayNameRef.current = roomDisplayName
      socket.emit('set-display-name', { roomId, name: roomDisplayName })
    }
    const reset = () => {
      pushedDisplayNameRef.current = ''
    }
    if (socket.connected) push()
    socket.on('connect', push)
    socket.on('disconnect', reset)
    return () => {
      socket.off('connect', push)
      socket.off('disconnect', reset)
    }
  }, [roomId, socket, roomDisplayName])
  // 由 WebrtcSharePage 采样上报，供状态面板显示
  const [hostStatsEdges, setHostStatsEdges] = useState<ShareEdgeStats[]>([])
  // 房主实测帧率，由 WebrtcSharePage 上报
  const [hostCaptureFps, setHostCaptureFps] = useState<number | null>(null)
  // 中继开启时观众不直连房主，标签如实标注
  const [hostSharingMode, setHostSharingMode] = useState<'direct' | 'relay'>(
    'direct'
  )
  const [isWebFullscreen, setIsWebFullscreen] = useState(false)

  // 同步房间号到 store 供依赖组件使用；activeRoomId 用于「回到房间」
  useEffect(() => {
    if (!roomId) return
    // 切换到其他房间时才释放旧房主身份；主动离开不释放，房间保持运行可返回
    const prevActive = useRoomStore.getState().activeRoomId
    if (prevActive && prevActive !== roomId && isHostOfRoom(prevActive)) {
      socket?.emit('host-leave', () => {
        /* ack */
      })
    }
    setRoomId(roomId)
    setActiveRoomId(roomId)
    setClientLoggerRoomId(roomId)
    setDanmakuRoomId(roomId)
  }, [
    roomId,
    socket,
    setRoomId,
    setActiveRoomId,
    setDanmakuRoomId,
  ])

  // 弹幕快照需房间准入后才读得到：房主直接读，观众等 join-approved 再读
  // 不在挂载时抢跑，否则审批房间/并发直连会 403 且不会自动重试
  useEffect(() => {
    if (!roomId) return
    if (isHost) {
      void loadDanmakuTracks(roomId)
      void loadDanmakuMeta(roomId)
      return
    }
    if (!socket) return
    const handleJoinApproved = (data?: { roomId?: string }) => {
      if (data?.roomId && data.roomId !== roomId) return
      void loadDanmakuTracks(roomId)
      void loadDanmakuMeta(roomId)
    }
    socket.on('join-approved', handleJoinApproved)
    return () => {
      socket.off('join-approved', handleJoinApproved)
    }
  }, [roomId, socket, isHost, loadDanmakuTracks, loadDanmakuMeta])

  useEffect(() => {
    return () => {
      setClientLoggerRoomId(null)
    }
  }, [])

  // room-closed 的唯一响应点：先停掉本机全部媒体流再退房，避免继续请求分片
  // 断连只暂停媒体，重连后由同步流程恢复
  const navigate = useNavigate()
  /** ALREADY_IN_ROOM 重试计数：旧 session 断开判定有延迟，延迟重试可恢复 */
  const hostAlreadyInRoomRetriesRef = useRef(0)
  useEffect(() => {
    if (!roomId || !socket) return

    const handleRoomClosed = (data: { roomId: string }) => {
      if (data.roomId !== roomId) return
      dispatchRoomMediaTeardown(true)
      message.warning(t('房间 {{roomId}} 已关闭', { roomId: data.roomId }))
      setTimeout(() => navigate('/room', { replace: true }), 600)
    }

    const handleDisconnect = () => {
      dispatchRoomMediaTeardown(false)
    }

    socket.on('room-closed', handleRoomClosed)
    socket.on('disconnect', handleDisconnect)
    return () => {
      socket.off('room-closed', handleRoomClosed)
      socket.off('disconnect', handleDisconnect)
    }
  }, [roomId, socket, navigate])

  // 监听后端广播的弹幕轨道同步事件（房主/观众均需要）
  useEffect(() => {
    if (!roomId || !socket) return

    const handleDanmakuTracksUpdated = (data: {
      roomId: string
      tracks: Parameters<typeof setDanmakuTracks>[0]
    }) => {
      if (data.roomId === roomId) {
        setDanmakuTracks(data.tracks)
      }
    }

    socket.on('danmaku-tracks-updated', handleDanmakuTracksUpdated)
    return () => {
      socket.off('danmaku-tracks-updated', handleDanmakuTracksUpdated)
    }
  }, [roomId, socket, setDanmakuTracks])

  // 监听后端广播的弹幕辅助数据同步事件（屏蔽词/已删除/实时弹幕记录）
  useEffect(() => {
    if (!roomId || !socket) return

    const handleDanmakuMetaUpdated = (data: {
      roomId: string
      meta: Parameters<typeof setDanmakuMeta>[0]
    }) => {
      if (data.roomId === roomId) {
        setDanmakuMeta(data.meta)
      }
    }

    socket.on('danmaku-meta-updated', handleDanmakuMetaUpdated)
    return () => {
      socket.off('danmaku-meta-updated', handleDanmakuMetaUpdated)
    }
  }, [roomId, socket, setDanmakuMeta])

  // 房主刷新或重连后，重新声明房主身份以恢复 sharer 会话
  useEffect(() => {
    if (!isHost || !roomId || !socket) return

    const registerHost = () => {
      socket.emit(
        'register-host',
        { roomId },
        (response: {
          success: boolean
          message?: string
          code?: string
          data?: {
            mode?: RoomMode
            shareMethod?: 'webrtc' | 'stream-push'
            name?: string | null
            streamKey?: string | null
            requireApproval?: boolean
            playback?: {
              currentTime: number
              isPlaying: boolean
              playbackRate: number
              duration?: number
              sourceUrl?: string
              sourceType?: string
              audioUrl?: string
              format?: MediaFormat
              videoCodec?: string
              audioCodec?: string
              cid?: number
              currentQn?: number
              acceptQuality?: {
                id: number
                label: string
                resolution?: string
              }[]
              currentMovieId?: number
              headers?: Record<string, string>
              updatedAt: number
            }
          }
        }) => {
          if (!response?.success) {
            console.warn('[RoomPage] register-host failed:', response?.message)
            // 旧 session 断开判定有延迟，先重试恢复房主身份，耗尽才回首页
            if (response?.code === 'ALREADY_IN_ROOM') {
              hostAlreadyInRoomRetriesRef.current += 1
              if (hostAlreadyInRoomRetriesRef.current <= 3) {
                setTimeout(() => registerHost(), 1500)
                return
              }
              hostAlreadyInRoomRetriesRef.current = 0
              message.error(response.message ?? t('该账户已在此房间内'))
              setTimeout(() => {
                window.location.href = '/'
              }, 2000)
              return
            }
            // 恢复失败：清除本地标记，回退观众流程
            clearHostRoomMark(roomId)
            // 失败也标记完成，避免面板不渲染
            setHostRegistered(true)
            return
          }
          // AckResponse 的业务数据在 data 字段内
          hostAlreadyInRoomRetriesRef.current = 0
          const data = response.data
          // 模式由后端唯一确定，不写 URL
          if (data?.mode) {
            setMode(data.mode)
          }
          if (data?.name) {
            setRoomName(data.name)
          }
          if (data?.shareMethod) {
            setShareMethod(data.shareMethod)
          }
          if (data?.streamKey !== undefined) {
            setStreamKey(data.streamKey)
          }
          // 以后端实际值为准，避免房主看到的开关状态与审批逻辑不一致
          if (data?.requireApproval !== undefined) {
            setRoomSettings({ requireApproval: data.requireApproval })
          }
          if (data?.playback) {
            setRecoveredPlayback(data.playback)
          }
          // 必须在 setRecoveredPlayback 之后标记完成
          setHostRegistered(true)
        }
      )
    }

    const handleRoomNameUpdated = (data: { roomId: string; name: string }) => {
      if (data.roomId === roomId) {
        setRoomName(data.name)
      }
    }

    if (socket.connected) {
      registerHost()
    }
    socket.on('connect', registerHost)
    socket.on('room-name-updated', handleRoomNameUpdated)
    return () => {
      socket.off('connect', registerHost)
      socket.off('room-name-updated', handleRoomNameUpdated)
    }
  }, [
    isHost,
    roomId,
    socket,
    setMode,
    setShareMethod,
    setStreamKey,
    setRoomName,
    setRoomSettings,
  ])

  const mode = storeMode

  if (!roomId) {
    return <RoomPanel />
  }

  const voiceChatPanel = (
    <VoiceChatPanel
      socket={socket}
      roomId={roomId}
      username={username}
      isHost={isHost}
      canManageVoice={isHost || isModerator}
    />
  )

  // 本机 HTTP 流量，root 额外显示服务端网卡流量；一起听时房间状态改走悬浮按钮
  const trafficPanel = (
    <TrafficPanel
      topSlot={
        mode === 'listen-together' ? (
          <RoomInfoFab roomId={roomId} isHost={isHost} />
        ) : undefined
      }
    />
  )

  // 宿主挂最外层：一起听会卸载整棵树、换片会重挂播放器，避免反复重建 WebGL
  let pageBody: ReactNode

  if (isHost) {
    // 一起听默认可用，无需 Beta 开关；语音与流量面板照常叠加
    const isListenTogether = mode === 'listen-together'

    // 不套 RoomLayout 外框
    if (isListenTogether) {
      pageBody = (
        <>
          {/* 共享同一音频引擎 */}
          <MusicPlayerProvider
            socket={socket}
            roomId={roomId}
            isHost
            username={username}
          >
            <MusicAppShell
              socket={socket}
              roomId={roomId}
              isHost
              username={username}
              // 房主天然有队列管理权限
              canManage
              // 模式切换入口在账户菜单
              roomModeMenu={{
                isHost: true,
                onSwitch: handleSwitchMode,
                isSwitching: isModeSwitching,
              }}
              isModeSwitching={isModeSwitching}
            />
          </MusicPlayerProvider>
        </>
      )
    }

    if (!isListenTogether) {
      const mainContent =
        mode === 'watch-together' ? (
          hostRegistered ? (
            <WatchTogetherPanel
              key={playerRemountKey}
              roomId={roomId}
              isHost
              isWebFullscreen={isWebFullscreen}
              onToggleWebFullscreen={() => setIsWebFullscreen((prev) => !prev)}
              initialPlayback={
                playerRemountKey === 'init' ? recoveredPlayback : null
              }
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Spinner tip={t('正在恢复房间...')} size={32} />
            </div>
          )
        ) : (
          <SharePage
            onStatsEdgesChange={setHostStatsEdges}
            onCaptureFpsChange={setHostCaptureFps}
            onSharingModeChange={setHostSharingMode}
          />
        )

      const controls =
        mode === 'screen-share' ? (
          <>
            <RoomInfoPanel roomId={roomId} isHost />
            {/* 共享中才渲染；未共享时「开始共享」卡片已有同一份设置
              观众端不渲染 WebrtcSharePage，桥里无绑定 */}
            {storeIsSharing && <ShareSettingsPanel />}
          </>
        ) : isListenTogether ? undefined : ( // 一起听：搜索与队列已并入主区域框架
          <>
            <RoomInfoPanel roomId={roomId} isHost />
            <MovieListPanel isHost />
            <MoviePushPanel isHost />
          </>
        )

      const controlLabels =
        mode === 'screen-share'
          ? // 第三张卡片是 RoomLayout 追加的评论区
            [t('房间状态'), t('共享设置'), t('评论区')]
          : isListenTogether
            ? // 一起听下方无控制卡片行
              undefined
            : [t('房间状态'), t('影片列表'), t('添加影片')]

      const roomLayout = (
        <RoomLayout
          isHost
          mainContent={mainContent}
          rightPanel={
            <CommentPanel
              socket={socket}
              roomId={roomId}
              commentsOnly={mode === 'screen-share'}
            />
          }
          edges={hostStatsEdges}
          captureFps={hostCaptureFps}
          sharingMode={hostSharingMode}
          controls={controls}
          controlLabels={controlLabels}
          webFullscreen={isWebFullscreen}
          onSwitchMode={handleSwitchMode}
          isModeSwitching={isModeSwitching}
        />
      )

      // Beta 关闭时走提示页，无需 Provider
      pageBody = (
        <>
          {roomLayout}
          {showVoiceChatButton && voiceChatPanel}
          {showTrafficPanel && trafficPanel}
        </>
      )
    }
  }

  // 一起听：WatchPage 内的音乐底板已含三面板，不额外叠加；其他模式与房主端同形态
  if (!isHost) {
    const audienceInMusic = mode === 'listen-together'
    // topSlot 挂房间状态按钮，保留原工具坞入口
    const audienceTrafficPanel = (
      <TrafficPanel topSlot={<RoomInfoFab roomId={roomId} isHost={isHost} />} />
    )
    pageBody = (
      <>
        <WatchPage />
        {!audienceInMusic && (
          <>
            {showVoiceChatButton && voiceChatPanel}
            {showTrafficPanel && audienceTrafficPanel}
          </>
        )}
      </>
    )
  }

  return (
    <>
      {pageBody}
      {/* 独立悬浮层：不随模式或换片卸载，房主与观众共用一份实现
          Beta 关闭时整个宿主不挂载，事件订阅与约 1MB 引擎都不加载
          Beta 打开后再由「显示房间角色」决定具体房间是否显示
          条件挂载而非宿主内提前 return
          后者仍会拉下模块 */}
      {showRoomCharacter && (
        <Suspense fallback={null}>
          <RoomLive2DHost
            roomId={roomId}
            socket={socket}
            isHost={isHost}
            mode={mode}
          />
        </Suspense>
      )}
    </>
  )
}

export default RoomPage
