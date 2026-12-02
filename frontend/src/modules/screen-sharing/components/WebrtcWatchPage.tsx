/**
 * WebRTC 屏幕共享观众端：进房发 share.hello，由服务端下发候选驱动 ShareViewerSession 建连
 * 解出首帧才算接上；恢复预算 2 次，耗尽后由用户点刷新
 * UI 与 OBS 观众端共用 PlayerChrome，媒体内容换成 RemoteVideoPlayer
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  PauseCircle,
  Pencil,
  PictureInPicture,
  PictureInPicture2,
  Volume2,
  X,
} from 'lucide-react'
import { message } from '@/components/ui/message'
import { Slider } from '@/components/ui/Slider'
import { Tag } from '@/components/ui/Tag'
import { IconButton } from '@/components/VideoControls'
import { cn } from '@/lib/utils'
import {
  AnnotationLayer,
  AnnotationToolbar,
  type AnnotationTool,
} from '@/components/AnnotationLayer'
import { CommentPanel } from '@/components/CommentPanel'
import { CommentListSheet } from '@/components/CommentListSheet'
import { RoomLayout } from '@/modules/room/components/RoomLayout'
import { RoomInfoPanel } from '@/modules/room/components/RoomInfoPanel'
import { useIsLandscapeShort } from '@/hooks/useMediaQuery'
import { useSocket } from '@/hooks/useSocket'
import { useWakeLock } from '@/hooks/useWakeLock'
import { usePiikShareViewer } from '@/modules/piik-share/usePiikShareViewer'
import { ViewerAudio, type ViewerAudioSnapshot } from '../core/viewer-audio'
import {
  loadViewerVolume,
  saveViewerVolume,
  VIEWER_VOLUME_MAX,
} from '../utils/mediaSettingsStorage'
import { viewerStatusText } from '../utils/shareMessages'
import { RemoteVideoPlayer } from './RemoteVideoPlayer'
import { PlayerChrome, type PlayerChromeStatus } from './PlayerChrome'
import { t } from '@/i18n'

declare global {
  interface HTMLVideoElement {
    requestPictureInPicture(): Promise<unknown>
  }
  interface Document {
    readonly pictureInPictureElement: HTMLVideoElement | null
    readonly pictureInPictureEnabled: boolean
    exitPictureInPicture(): Promise<void>
  }
}

interface WebrtcWatchPageProps {
  roomId: string
}

type ConnectionState = RTCPeerConnectionState

function getConnectionStateText(state: ConnectionState): string {
  switch (state) {
    case 'connecting':
      return t('连接中')
    case 'connected':
      return t('已连接')
    case 'disconnected':
      return t('已断开')
    case 'failed':
      return t('连接失败')
    case 'closed':
      return t('连接已关闭')
    default:
      return t('等待连接')
  }
}

function getConnectionStateColor(
  state: ConnectionState
): 'default' | 'primary' | 'success' | 'danger' {
  switch (state) {
    case 'connected':
      return 'success'
    case 'connecting':
      return 'primary'
    case 'disconnected':
    case 'failed':
    case 'closed':
      return 'danger'
    default:
      return 'default'
  }
}

function WebrtcWatchPage({ roomId }: WebrtcWatchPageProps) {
  const { socket, connected } = useSocket()

  // 静音与音量以 ViewerAudio 快照为准：增益模式下 video.muted 被强置为 true，不可反推
  const [audioSnapshot, setAudioSnapshot] = useState<ViewerAudioSnapshot>({
    level: 1,
    muted: false,
    boostAvailable: typeof AudioContext !== 'undefined',
  })
  const viewerAudioRef = useRef<ViewerAudio | null>(null)
  const isMuted = audioSnapshot.muted || audioSnapshot.level === 0
  const [isPlaying, setIsPlaying] = useState(true)
  const [videoResolution, setVideoResolution] = useState<{
    width: number
    height: number
  } | null>(null)
  const [isPictureInPicture, setIsPictureInPicture] = useState(false)
  const [isPiPSupported] = useState(
    () => typeof document !== 'undefined' && document.pictureInPictureEnabled
  )
  const [annotationTool, setAnnotationTool] = useState<AnnotationTool>('pen')
  const [annotationColor, setAnnotationColor] = useState('#f76f53')
  const [annotationWidth, setAnnotationWidth] = useState(3)
  const [showAnnotationToolbar, setShowAnnotationToolbar] = useState(false)
  // 横屏矮窗批注工具改横排，避免竖向面板顶到画面上沿
  const landscapeShort = useIsLandscapeShort()
  const annotationRef = useRef<{ clear: () => void }>(null)
  const [isWebFullscreen, setIsWebFullscreen] = useState(false)
  // 手机竖屏非全屏：控制栏「查看全部评论」弹出大列表
  const [commentSheetOpen, setCommentSheetOpen] = useState(false)

  // 回调 ref 触发 videoVersion：远端流可能先于元素到达，元素就位后需补绑 srcObject
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [videoVersion, setVideoVersion] = useState(0)
  const setVideoRef = useCallback((node: HTMLVideoElement | null) => {
    const prev = videoRef.current
    videoRef.current = node
    if (node && !prev) setVideoVersion((v) => v + 1)
  }, [])

  const {
    remoteStream,
    hasRemoteStream,
    hasRemoteAudio,
    connectionState,
    state,
    sharingMode,
    edges,
    logs,
    clearLogs,
    retry,
  } = usePiikShareViewer({ roomId, videoRef, videoVersion })

  // 恢复预算耗尽：提示用户点刷新，不再无限重连
  useEffect(() => {
    if (state.exhausted) message.warning(t('连接已断开，请点击刷新重试'))
  }, [state.exhausted])

  // 卸载清画面，避免下次进房短暂显示上一场最后一帧
  useEffect(() => {
    return () => {
      if (videoRef.current) videoRef.current.srcObject = null
    }
  }, [])

  // 防息屏：移动 / 平板观看时保持常亮，桌面与页面不可见时内部自动失效
  useWakeLock(hasRemoteStream && isPlaying)

  // 网页全屏按 ESC 退出
  useEffect(() => {
    if (!isWebFullscreen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsWebFullscreen(false)
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isWebFullscreen])

  // 分辨率 / PiP 监听
  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    const handleLoadedMetadata = () =>
      setVideoResolution({ width: video.videoWidth, height: video.videoHeight })
    const handleEnterPiP = () => setIsPictureInPicture(true)
    const handleLeavePiP = () => setIsPictureInPicture(false)
    const pipEnter = 'enterpictureinpicture' as keyof HTMLVideoElementEventMap
    const pipLeave = 'leavepictureinpicture' as keyof HTMLVideoElementEventMap

    video.addEventListener('loadedmetadata', handleLoadedMetadata)
    video.addEventListener(pipEnter, handleEnterPiP)
    video.addEventListener(pipLeave, handleLeavePiP)

    const interval = setInterval(() => {
      if (video.videoWidth && video.videoHeight)
        setVideoResolution((prev) => {
          if (
            prev &&
            prev.width === video.videoWidth &&
            prev.height === video.videoHeight
          ) {
            return prev
          }
          return { width: video.videoWidth, height: video.videoHeight }
        })
    }, 1000)

    return () => {
      video.removeEventListener('loadedmetadata', handleLoadedMetadata)
      video.removeEventListener(pipEnter, handleEnterPiP)
      video.removeEventListener(pipLeave, handleLeavePiP)
      clearInterval(interval)
    }
  }, [hasRemoteStream, videoVersion])

  // 音量托管：videoVersion 变化即元素更换，重建 ViewerAudio
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const audio = new ViewerAudio(video, setAudioSnapshot)
    viewerAudioRef.current = audio
    audio.setLevel(loadViewerVolume())
    // 默认尝试有声播放；被浏览器拦下时 hook 静音重试，快照驱动「点击开启声音」提示
    audio.setMuted(false)
    return () => {
      audio.dispose()
      if (viewerAudioRef.current === audio) viewerAudioRef.current = null
    }
  }, [videoVersion])

  // 远端音轨换源只重建源节点，不动增益图与用户设置
  useEffect(() => {
    viewerAudioRef.current?.bind(remoteStream)
  }, [remoteStream, videoVersion])

  // 浏览器自动静音时点击提示恢复播放（需用户手势）
  const handleUnmute = useCallback(() => {
    const audio = viewerAudioRef.current
    if (!audio) return
    // 音量 0 时先恢复原音量
    if (audio.snapshot.level === 0) audio.setLevel(1)
    audio.setMuted(false)
    void videoRef.current?.play().catch(() => {})
  }, [])

  // 同步 play / pause 状态
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const handlePlay = () => setIsPlaying(true)
    const handlePause = () => setIsPlaying(false)
    video.addEventListener('play', handlePlay)
    video.addEventListener('pause', handlePause)
    return () => {
      video.removeEventListener('play', handlePlay)
      video.removeEventListener('pause', handlePause)
    }
  }, [videoVersion])

  const handleTogglePictureInPicture = async () => {
    const video = videoRef.current
    if (!video) return
    try {
      if (document.pictureInPictureElement === video)
        await document.exitPictureInPicture()
      else await video.requestPictureInPicture()
    } catch (err) {
      console.error('[WebrtcWatchPage] picture-in-picture error:', err)
      message.error(t('画中画模式不可用'))
    }
  }

  const handleToggleMute = useCallback(() => {
    const audio = viewerAudioRef.current
    if (!audio) return
    const { muted, level } = audio.snapshot
    if (muted || level === 0) {
      // 音量 0 时先恢复原音量
      if (level === 0) audio.setLevel(1)
      audio.setMuted(false)
      return
    }
    audio.setMuted(true)
  }, [])

  /** 音量 0–200%，写入即持久化 */
  const handleVolumeChange = useCallback((level: number) => {
    const clamped = Math.max(0, Math.min(VIEWER_VOLUME_MAX, level))
    viewerAudioRef.current?.setLevel(clamped)
    saveViewerVolume(clamped)
  }, [])

  const handleTogglePlayPause = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      void video.play().catch(() => {})
    } else {
      video.pause()
    }
  }, [])

  const handleRefresh = useCallback(() => {
    retry()
  }, [retry])

  const handleToggleWebFullscreen = useCallback(() => {
    setIsWebFullscreen((prev) => !prev)
  }, [])

  // 未接到画面时区分「房主没共享」与「正在建连」
  const displayConnectionState: ConnectionState = hasRemoteStream
    ? connectionState
    : state.recovering
      ? 'disconnected'
      : state.sharing
        ? 'connecting'
        : 'new'

  // 接到画面后只有房主暂停会改状态（画面冻结在最后一帧）
  const playerStatus: PlayerChromeStatus = hasRemoteStream
    ? state.paused
      ? 'paused'
      : 'playing'
    : state.exhausted
      ? 'error'
      : 'connecting'

  // 与 RoomLayout rightPanel 同源；全屏时侧栏隐藏，分屏里由 PlayerChrome 挂载
  const commentPanel = (
    <CommentPanel socket={socket} roomId={roomId} commentsOnly />
  )

  // 播放壳之外的控制项：增益滑杆、画中画、批注
  const extraControls = (
    <>
      {hasRemoteAudio && (
        <div className="flex items-center gap-1.5">
          {/* 音量 0–200%：超过 100% 靠增益，不支持 Web Audio 时上限 100% */}
          <Slider
            size="sm"
            showValue={false}
            min={0}
            max={audioSnapshot.boostAvailable ? 200 : 100}
            step={1}
            value={Math.round(audioSnapshot.level * 100)}
            onChange={(value) => handleVolumeChange(value / 100)}
            className="w-20"
            aria-label={t('音量')}
          />
          <span
            className={cn(
              'w-8 shrink-0 text-[10px] tabular-nums',
              audioSnapshot.level > 1
                ? 'font-semibold text-[var(--md-sys-color-primary)]'
                : 'text-[var(--md-sys-color-on-surface-variant)]'
            )}
          >
            {Math.round(audioSnapshot.level * 100)}%
          </span>
        </div>
      )}
      {isPiPSupported && (
        <IconButton
          icon={
            isPictureInPicture ? <PictureInPicture2 /> : <PictureInPicture />
          }
          label={isPictureInPicture ? t('退出画中画') : t('画中画')}
          onClick={() => void handleTogglePictureInPicture()}
        />
      )}
      <IconButton
        icon={showAnnotationToolbar ? <X /> : <Pencil />}
        label={showAnnotationToolbar ? t('关闭批注') : t('批注')}
        active={showAnnotationToolbar}
        onClick={() => setShowAnnotationToolbar((prev) => !prev)}
      />
    </>
  )

  const extraStatus = (
    <>
      <Tag color={connected ? 'success' : 'default'}>
        {connected ? t('已连接') : t('未连接')}
      </Tag>
      <Tag color="primary">{t('已加入')}</Tag>
      <Tag color={getConnectionStateColor(displayConnectionState)}>
        {getConnectionStateText(displayConnectionState)}
      </Tag>
      {videoResolution && (
        <span className="text-[10px] tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
          {t('分辨率：{{width}} x {{height}}', {
            width: videoResolution.width,
            height: videoResolution.height,
          })}
        </span>
      )}
    </>
  )

  const playerContent = (
    <PlayerChrome
      status={playerStatus}
      sourceLabel={t('WebRTC 共享')}
      isPlaying={isPlaying}
      isMuted={isMuted}
      onTogglePlayPause={handleTogglePlayPause}
      onToggleMute={handleToggleMute}
      onRefresh={handleRefresh}
      webFullscreen={isWebFullscreen}
      onToggleWebFullscreen={handleToggleWebFullscreen}
      commentPanel={commentPanel}
      onOpenCommentSheet={() => setCommentSheetOpen(true)}
      canOpenCommentSheet={!isWebFullscreen}
      extraControls={extraControls}
      extraStatus={extraStatus}
      overlayOwner="webrtc-watch"
      // 批注面板随控制栏显隐；批注本身保持激活
      barPopoverAlign={landscapeShort ? 'center' : 'right'}
      barPopover={
        showAnnotationToolbar ? (
          <AnnotationToolbar
            compact={landscapeShort}
            tool={annotationTool}
            color={annotationColor}
            width={annotationWidth}
            onToolChange={setAnnotationTool}
            onColorChange={setAnnotationColor}
            onWidthChange={setAnnotationWidth}
            onClear={() => annotationRef.current?.clear()}
            canClear
          />
        ) : undefined
      }
      overlay={
        <>
          {/* 最后一帧停着且 statusTip 不显示，需提示区分暂停与断网 */}
          {state.paused && hasRemoteStream && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/55">
              <div className="flex flex-col items-center gap-2 text-white">
                <PauseCircle className="h-8 w-8" />
                <span className="text-sm font-medium">
                  {t('房主已暂停共享')}
                </span>
              </div>
            </div>
          )}
          {hasRemoteStream && hasRemoteAudio && isMuted && (
            <button
              type="button"
              onClick={handleUnmute}
              className="absolute left-1/2 top-4 z-10 flex -translate-x-1/2 items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-white shadow-lg transition-colors hover:brightness-110"
              style={{ backgroundColor: 'rgba(0, 0, 0, 0.72)' }}
            >
              <Volume2 className="h-4 w-4" />
              {t('浏览器已自动静音，点击开启声音')}
            </button>
          )}
        </>
      }
    >
      <RemoteVideoPlayer
        videoRef={videoRef}
        setVideoRef={setVideoRef}
        isMuted={isMuted}
        managedMuted
        hasRemoteStream={hasRemoteStream}
        edges={edges}
        statusTip={viewerStatusText(state)}
      />
      <AnnotationLayer
        ref={annotationRef}
        socket={socket}
        roomId={roomId}
        active={showAnnotationToolbar}
        tool={annotationTool}
        color={annotationColor}
        width={annotationWidth}
      />
    </PlayerChrome>
  )

  return (
    <>
      <RoomLayout
        isHost={false}
        mainContent={playerContent}
        edges={edges}
        sharingRole="receiver"
        sharingMode={sharingMode}
        connectionLog={logs}
        onClearConnectionLog={clearLogs}
        sharingActive
        webFullscreen={isWebFullscreen}
        rightPanel={commentPanel}
        controls={<RoomInfoPanel roomId={roomId} isHost={false} />}
        controlLabels={[t('房间状态')]}
      />
      <CommentListSheet
        open={commentSheetOpen}
        roomId={roomId}
        onClose={() => setCommentSheetOpen(false)}
      />
    </>
  )
}

export default WebrtcWatchPage
