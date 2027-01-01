/**
 * 一起看播放器业务核心：同步编排、申请审批、弹幕、字幕、清晰度与控制栏。
 * 由 WatchTogetherPanel 在 ArtPlayer 就绪后渲染，UI 通过 Portal 挂到 Shell 插槽
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type Artplayer from 'artplayer'
import { cn, formatDuration } from '@/lib/utils'
import { PlayerControlBar } from './PlayerControlBar'
import { Text } from '@/components/ui/Typography'
import { message } from '@/components/ui/message'
import { Spinner } from '@/components/ui/Spinner'
import { Button } from '@/components/ui/Button'
import { useSocket } from '@/hooks/useSocket'
import { useSubtitles, type EmbeddedSource } from '@/hooks/useSubtitles'
import { useSubtitleRenderMode } from '@/hooks/useSubtitleRenderMode'
import { useCliAgent } from '@/hooks/useCliAgent'
import { useWakeLock } from '@/hooks/useWakeLock'
import { useRoomStore } from '@/store/roomStore'
import { usePlayerPrefsStore } from '@/store/playerPrefsStore'
import { useCliAgentStore } from '@/store/cliAgentStore'
import { getBilibiliParseOptions } from '@/modules/bilibili/parseOptions'
import { DanmakuLayer } from '@/modules/danmaku/components/DanmakuLayer'
import { VideoStatsMenu } from '@/components/VideoStatsMenu'
import { useWatchTogether } from './useWatchTogether'
import { useRequestChannel, type PendingApproval } from './useRequestChannel'
import { useDanmakuBridge } from './useDanmakuBridge'
import { useControlBarVisibility } from './useControlBarVisibility'
import { ATTACH_STAGE_LABELS } from '@/modules/sync-playback/hooks/useVideoSource'
import { FullscreenCommentDock } from './FullscreenCommentDock'
import {
  RequestNotification,
  type RequestNotificationItem,
} from '@/components/ui/RequestNotification'
import type { MediaFormat } from '@/lib/mediaFormat'
import { useVideoPlayingState } from '@/modules/art-player/useVideoPlayingState'
import { SettingsPanel } from '@/components/VideoPlayer/SettingsPanel'
import { SubtitleLayer } from '@/components/VideoPlayer/SubtitleLayer'
import { isCliProxyUrl } from '@/modules/player/services/url-proxy'
import {
  isDirectPlayback,
  usesDirectMedia,
} from '@/modules/movie-source/media-policy'
import { getEmbyMediaSourceId } from '@/modules/emby/playbackMode'
import { normalizeAudioCodec, needsBrowserTranscode } from '@/lib/audioCodecs'
import { isPlaysVideoSupported } from '@/modules/player'
import type { ArtSlots } from './types'
import {
  isIOSDevice,
  supportsContainerFullscreen,
  getFullscreenElement,
  isElementFullscreen,
  exitFullscreen,
  requestFullscreen,
  onFullscreenChange,
} from '@/lib/fullscreen-utils'
import { t } from '@/i18n'

interface WatchTogetherCoreProps {
  roomId: string
  isHost: boolean
  art: Artplayer
  video: HTMLVideoElement
  videoRef: React.RefObject<HTMLVideoElement | null>
  stageRef: React.RefObject<HTMLDivElement | null>
  slots: ArtSlots
  isWebFullscreen?: boolean
  onToggleWebFullscreen?: () => void
  initialPlayback?: {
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
  } | null
}

export function WatchTogetherCore({
  roomId,
  isHost,
  art,
  video,
  videoRef,
  stageRef,
  slots,
  isWebFullscreen,
  onToggleWebFullscreen,
  initialPlayback,
}: WatchTogetherCoreProps) {
  const { socket } = useSocket()
  // CLI 健康检查与事件监听提升到全局，不依赖设置面板是否渲染
  useCliAgent()
  const cliAgentsCount = useCliAgentStore((s) => s.agents.length)
  const triggerReloadBilibili = useRoomStore((s) => s.triggerReloadBilibili)
  const triggerViewerSourceReload = useRoomStore(
    (s) => s.triggerViewerSourceReload
  )
  const setMode = useRoomStore((state) => state.setMode)
  const isReloading = useRoomStore((state) => state.isReloading)
  // 下载进度由同步 hook 写入，房主/观众共享
  const bufferProgress = useRoomStore((state) => state.bufferProgress)
  // 观众端本地 CLI 覆盖的源（用于统计展示）
  const viewerCliResolvedSource = useRoomStore(
    (state) => state.viewerCliResolvedSource
  )
  const currentMovieId = useRoomStore((state) => state.currentMovieId)
  const currentMovie = useRoomStore((state) =>
    state.movies.find((mv) => mv.id === state.currentMovieId)
  )
  const currentMovieDirectLink = currentMovie
    ? usesDirectMedia(currentMovie)
    : false
  const currentMovieSourceType = useRoomStore(
    (state) =>
      state.movies.find((m) => m.id === state.currentMovieId)?.sourceType ?? ''
  )
  // 仅 server-files 源有值，用于加载内嵌字幕
  const currentMoviePath = useRoomStore(
    (state) =>
      state.movies.find((m) => m.id === state.currentMovieId)?.path ?? null
  )
  // playsvideo 开关缺省视为开启，与 shouldUsePlaysVideo 的 !== false 一致
  const currentMoviePlaysvideoEnabled = useRoomStore((state) => {
    const m = state.movies.find((mv) => mv.id === state.currentMovieId)
    return m ? m.playsvideoEnabled !== false : true
  })
  const {
    watchTogether,
    setWatchTogether,
    forceSync,
    isResolving,
    attachProgress,
    currentQuality,
    availableQualities,
    reloadVideo,
    reloadBilibili,
    loadMovieError,
    retryLoadMovie,
    sendControl,
  } = useWatchTogether({
    roomId,
    isHost,
    videoRef,
    initialPlayback,
  })

  const subtitles = useSubtitles({ roomId, isHost })

  // 内嵌字幕源：server-files 走后端本地文件，webdav/openlist 中转或直链走前端 MKV demux，
  // emby/jellyfin 用自带字幕接口；直链失败静默
  const embeddedSource: EmbeddedSource | null = (() => {
    if (currentMovieSourceType === 'server-files' && currentMoviePath) {
      return { kind: 'server-files', path: currentMoviePath }
    }
    // emby/jellyfin 用自带接口，不受直链限制
    if (
      (currentMovieSourceType === 'emby' ||
        currentMovieSourceType === 'jellyfin') &&
      currentMovieId != null
    ) {
      return {
        kind: currentMovieSourceType as 'emby' | 'jellyfin',
        movieId: currentMovieId,
        url: watchTogether.sourceUrl || undefined,
        mediaSourceId:
          getEmbyMediaSourceId(watchTogether.sourceUrl || '') ||
          getEmbyMediaSourceId(currentMovie?.url || ''),
        directLink: currentMovieDirectLink,
      }
    }
    if (
      (currentMovieSourceType === 'webdav' ||
        currentMovieSourceType === 'openlist') &&
      currentMovieId != null &&
      watchTogether.sourceUrl
    ) {
      return {
        kind: currentMovieSourceType as 'webdav' | 'openlist',
        movieId: currentMovieId,
        // 直链时前端 demux 是唯一路径
        url: watchTogether.sourceUrl,
        // 直链失败不回退后端 ffmpeg（后端访问不到）
        directLink: currentMovieDirectLink,
      }
    }
    return null
  })()
  const canEnableEmbedded = isHost && embeddedSource !== null

  // 切影片时清空旧字幕；webdav/ftp/openlist/server-files 搜索同目录字幕并探测内嵌轨道
  // 观众不搜索外挂字幕，但本地提取内嵌字幕（seek 感知）
  const supportedSubtitleSources = ['webdav', 'ftp', 'openlist', 'server-files']
  useEffect(() => {
    if (currentMovieId == null) return
    if (isHost) {
      subtitles.clearTracks()
      if (supportedSubtitleSources.includes(currentMovieSourceType)) {
        void subtitles.searchAutoSubtitles(currentMovieId)
      }
    }
    // 内嵌提取预取数 MB 文件头：等首帧后再排队，最多 8 秒，避免与起播抢带宽
    let embeddedTimer: ReturnType<typeof setTimeout> | undefined
    let embeddedFallback: ReturnType<typeof setTimeout> | undefined
    let embeddedTarget: HTMLVideoElement | null = null
    let embeddedRun: (() => void) | null = null
    const extractEmbedded = (path: string, url?: string) => {
      let started = false
      const run = () => {
        if (started) return
        started = true
        if (embeddedTarget) embeddedTarget.removeEventListener('canplay', run)
        if (embeddedFallback) clearTimeout(embeddedFallback)
        // 首帧后再让出 0.8s 填缓冲
        embeddedTimer = setTimeout(() => {
          void subtitles.loadEmbeddedSubtitles(
            path,
            url,
            // seek 感知：优先处理播放位置附近
            () => videoRef.current?.currentTime ?? null
          )
        }, 800)
      }
      embeddedRun = run
      const video = videoRef.current
      if (!video || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
        run()
        return
      }
      embeddedTarget = video
      video.addEventListener('canplay', run, { once: true })
      embeddedFallback = setTimeout(run, 8000)
    }

    if (currentMovieSourceType === 'server-files' && currentMoviePath) {
      extractEmbedded(currentMoviePath)
    }
    // 挂载源用前端 demux 提取内嵌字幕，直链时唯一路径
    if (
      (currentMovieSourceType === 'webdav' ||
        currentMovieSourceType === 'openlist') &&
      watchTogether.sourceUrl
    ) {
      extractEmbedded(currentMoviePath ?? '', watchTogether.sourceUrl)
    }
    return () => {
      clearTimeout(embeddedTimer)
      clearTimeout(embeddedFallback)
      if (embeddedTarget && embeddedRun) {
        embeddedTarget.removeEventListener('canplay', embeddedRun)
      }
      // 切源时取消进行中的提取流（Range 拉流可达数分钟），否则中转流量持续到自然完成
      subtitles.cancelEmbeddedExtraction()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentMovieId,
    isHost,
    currentMovieSourceType,
    currentMoviePath,
    watchTogether.sourceUrl,
  ])

  // CLI 代理上线时自动重载：agents 由空变非空且当前源未走代理
  const prevCliAgentsCountRef = useRef(0)
  // 60s 冷却，避免 CLI 掉线重连反复重载
  const lastCliAutoReloadAtRef = useRef(0)
  useEffect(() => {
    const prev = prevCliAgentsCountRef.current
    prevCliAgentsCountRef.current = cliAgentsCount
    // 仅 agents 从 0 变正时触发
    if (prev !== 0 || cliAgentsCount === 0) return
    if (currentMovieId == null) return
    const { cliEnabled } = getBilibiliParseOptions(currentMovieId)
    if (!cliEnabled) return
    const state = useRoomStore.getState().watchTogether
    if (state.sourceType !== 'bilibili' || !state.sourceUrl) return
    // 当前源已走 CLI 代理则不再重载
    if (isCliProxyUrl(state.sourceUrl) || isCliProxyUrl(state.audioUrl ?? '')) {
      return
    }
    // 60s 内只自动重载一次
    const now = Date.now()
    if (now - lastCliAutoReloadAtRef.current < 60_000) return
    lastCliAutoReloadAtRef.current = now
    if (isHost) {
      triggerReloadBilibili()
    } else {
      triggerViewerSourceReload()
    }
  }, [
    cliAgentsCount,
    currentMovieId,
    isHost,
    triggerReloadBilibili,
    triggerViewerSourceReload,
  ])

  // 观众申请状态（加入/跳转/暂停）：加入申请按队列处理，多个观众同时申请不互相覆盖
  const [pendingJoins, setPendingJoins] = useState<string[]>([])

  // 房主离线后观众进入自主控制；房主重连恢复申请模式。
  // 状态放 roomStore：心跳、加入 ack、socket 重连都可能写入，覆盖错过离线事件的场景
  const hostOffline = useRoomStore((state) => state.hostOffline)
  const setHostOffline = useRoomStore((state) => state.setHostOffline)

  const autoApproveRequests = useRoomStore((state) => state.autoApproveRequests)
  const autoApproveRef = useRef(autoApproveRequests)
  useEffect(() => {
    autoApproveRef.current = autoApproveRequests
  }, [autoApproveRequests])

  useEffect(() => {
    if (!socket || isHost) return
    const handleHostDisconnected = () => setHostOffline(true)
    const handleHostReconnect = () => setHostOffline(false)
    socket.on('host-disconnected', handleHostDisconnected)
    socket.on('sharer-ready', handleHostReconnect)
    return () => {
      socket.off('host-disconnected', handleHostDisconnected)
      socket.off('sharer-ready', handleHostReconnect)
    }
  }, [socket, isHost, setHostOffline])

  // 弹幕桥接见 useDanmakuBridge
  const {
    danmakuLayerRef,
    danmakuEnabled,
    blockKeywords,
    style,
    setStyle,
    setFilters,
    setAdvancedStyle,
    resetStyle,
    handleToggleDanmaku,
    handleDanmakuClick,
    handleSendDanmaku,
  } = useDanmakuBridge({
    socket,
    roomId,
    videoRef,
    cid: watchTogether.cid,
    sourceType: watchTogether.sourceType,
    isHost,
  })

  const [settingsOpen, setSettingsOpen] = useState(false)

  const [playerNotices, setPlayerNotices] = useState<
    { id: number; text: string; type: 'info' | 'success' | 'error' }[]
  >([])
  const noticeIdRef = useRef(0)
  const addPlayerNotice = useCallback(
    (text: string, type: 'info' | 'success' | 'error' = 'info') => {
      const id = ++noticeIdRef.current
      setPlayerNotices((prev) => [...prev, { id, text, type }])
      setTimeout(() => {
        setPlayerNotices((prev) => prev.filter((n) => n.id !== id))
      }, 3500)
    },
    []
  )

  // 音频编码提示：白名单见 lib/audioCodecs，与 needsBrowserTranscode 同源。
  // emby/jellyfin 由服务端转 HLS；playsvideo 在浏览器转 AAC（中转与直链均可）；
  // 引擎未接管时直推会无声，提示用户开启影片级开关。
  // 编码名先归一化：B站 mp4a.40.x 实为 AAC
  const lastAudioNoticeRef = useRef('')
  useEffect(() => {
    if (!watchTogether.sourceUrl) return
    const codec = normalizeAudioCodec(watchTogether.audioCodec)
    if (!codec) return
    // 白名单编码原生可播，不提示
    if (!needsBrowserTranscode(codec)) return

    // 同一影片+编码只提示一次
    const key = `${currentMovieId ?? ''}:${codec}`
    if (lastAudioNoticeRef.current === key) return
    lastAudioNoticeRef.current = key

    if (
      currentMovieSourceType === 'emby' ||
      currentMovieSourceType === 'jellyfin'
    ) {
      addPlayerNotice(
        t('音轨编码 {{value}} 不受浏览器支持，已由媒体服务器转码为 AAC', {
          value: codec.toUpperCase(),
        }),
        'info'
      )
    } else if (currentMoviePlaysvideoEnabled && isPlaysVideoSupported()) {
      // playsvideo 接管时会自动转 AAC，无需提示
      addPlayerNotice(
        t(
          '音轨编码 {{value}} 不受浏览器支持，浏览器转码引擎正在实时转码为 AAC',
          { value: codec.toUpperCase() }
        ),
        'info'
      )
    } else {
      // 引擎未接管：直推无声，给出修复指引
      addPlayerNotice(
        t(
          '音轨编码 {{value}} 不受浏览器支持且浏览器转码引擎未启用，播放将无声；可在影片解析设置中开启「浏览器转码引擎」后重试',
          { value: codec.toUpperCase() }
        ),
        'error'
      )
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    watchTogether.sourceUrl,
    watchTogether.audioCodec,
    currentMovieId,
    currentMovieSourceType,
    currentMoviePlaysvideoEnabled,
  ])

  // seek/pause/play 申请协议同构，差异由 useRequestChannel 参数表达
  const seekChannel = useRequestChannel({
    kind: 'seek',
    socket,
    roomId,
    isHost,
    videoRef,
    autoApproveRef,
    addPlayerNotice,
    // 观众端不重复设置 currentTime，跟随房主广播
    applyOnHostGrant: (video, detail) => {
      if (typeof detail.time === 'number' && Number.isFinite(detail.time)) {
        video.currentTime = detail.time
      }
    },
    // 只合并目标时间相同的 seek 申请
    mergeKeyOf: (detail) => String(detail.time),
  })
  const pauseChannel = useRequestChannel({
    kind: 'pause',
    socket,
    roomId,
    isHost,
    videoRef,
    autoApproveRef,
    addPlayerNotice,
    applyOnHostGrant: (video) => video.pause(),
    // 房主端已暂停时不会广播，观众需自行暂停避免按钮状态卡住
    applyOnViewerConfirm: (video) => {
      if (!video.paused) video.pause()
    },
  })
  const playChannel = useRequestChannel({
    kind: 'play',
    socket,
    roomId,
    isHost,
    videoRef,
    autoApproveRef,
    addPlayerNotice,
    applyOnHostGrant: (video) => {
      void video.play().catch(() => {
        /* 浏览器自动播放策略可能拒绝，忽略 */
      })
    },
    // 同上：房主端 play() 被自动播放策略拒绝时不广播 play，观众需自行起播
    applyOnViewerConfirm: (video) => {
      if (video.paused) {
        void video.play().catch(() => {
          /* 浏览器自动播放策略可能拒绝，忽略 */
        })
      }
    },
  })

  // 粗指针或支持多点触控视为移动端
  const isMobile = useMemo(
    () =>
      typeof window !== 'undefined' &&
      (navigator.maxTouchPoints > 0 ||
        window.matchMedia('(pointer: coarse)').matches),
    []
  )

  // 控制栏显隐状态机见 useControlBarVisibility
  const { controlBarVisible, controlBarHideMode, handleToggleHideMode } =
    useControlBarVisibility({
      stageRef,
      isMobile,
    })

  // iOS 不支持容器全屏，用网页全屏；其他平台用 Fullscreen API
  const iosDevice = useMemo(() => isIOSDevice(), [])
  const [isNativeFs, setIsNativeFs] = useState(false)

  useEffect(() => {
    if (iosDevice) return
    const onFsChange = () => {
      const active = Boolean(getFullscreenElement())
      setIsNativeFs(active)
      // 全屏切换后派发 resize，避免某些浏览器下 MSE video 黑屏
      window.dispatchEvent(new Event('resize'))
    }
    const dispose = onFullscreenChange(onFsChange)
    return dispose
  }, [iosDevice])

  // iOS 下原生全屏状态等同于网页全屏
  const isFullscreen = iosDevice ? Boolean(isWebFullscreen) : isNativeFs

  const handleToggleFullscreen = useCallback(() => {
    // iOS 降级为网页全屏，保留自定义控制栏与弹幕层
    if (iosDevice || !supportsContainerFullscreen()) {
      onToggleWebFullscreen?.()
      return
    }
    // 对 .zart-stage 全屏而非 video：控制栏、弹幕层、设置面板都在祖先容器上
    // 对 video 全屏会遮住这些 UI；stage 进入 top layer 后也不受 backdrop-filter 影响
    const stage = stageRef.current
    if (!stage) return
    // 只在舞台自身全屏时退出，避免退掉整页全屏或别处的全屏
    if (isElementFullscreen(stage)) {
      void exitFullscreen()
    } else {
      void requestFullscreen(stage).catch(() => {
        // 原生全屏失败时降级为网页全屏
        onToggleWebFullscreen?.()
      })
    }
  }, [stageRef, iosDevice, onToggleWebFullscreen])

  // 仅在 store 无权威 duration 时用 video.duration 填充
  useEffect(() => {
    const storeDuration = useRoomStore.getState().watchTogether.duration
    if (Number.isFinite(storeDuration) && storeDuration > 0) return

    const detectDuration = () => {
      const sd = video.dataset.serverDuration
      if (sd) {
        const d = parseFloat(sd)
        if (Number.isFinite(d) && d > 0) {
          setWatchTogether({ duration: d })
          return true
        }
      }
      if (video.duration && isFinite(video.duration) && video.duration > 0) {
        setWatchTogether({ duration: video.duration })
        return true
      }
      if (video.seekable && video.seekable.length > 0) {
        const end = video.seekable.end(video.seekable.length - 1)
        if (isFinite(end) && end > 0) {
          setWatchTogether({ duration: end })
          return true
        }
      }
      return false
    }

    const handleLoadedMetadata = () => {
      detectDuration()
    }
    const handleProgress = () => {
      detectDuration()
    }

    video.addEventListener('loadedmetadata', handleLoadedMetadata)
    video.addEventListener('progress', handleProgress)
    return () => {
      video.removeEventListener('loadedmetadata', handleLoadedMetadata)
      video.removeEventListener('progress', handleProgress)
    }
  }, [video, setWatchTogether])

  // 字幕分派由 useSubtitleRenderMode 决定：ASS/SSA 走 libass，其余走兼容层
  const subtitleRenderMode = useSubtitleRenderMode()
  const activeSubtitleTrack =
    subtitles.activeTrackIndex >= 0
      ? (subtitles.subtitleTracks[subtitles.activeTrackIndex] ?? null)
      : null
  const activeSubtitleCues =
    subtitles.subtitleEnabled && activeSubtitleTrack
      ? activeSubtitleTrack.cues
      : []
  /** 轨道标识：切影片/切轨/源文本长度变化时重建 libass 实例 */
  const subtitleTrackKey = `${currentMovieId ?? 'live'}:${subtitles.activeTrackIndex}:${
    activeSubtitleTrack?.label ?? ''
  }:${activeSubtitleTrack?.source?.text.length ?? 0}`

  useEffect(() => {
    if (!socket || !isHost) return

    const handleJoinRequest = (data: { viewerSocketId: string }) => {
      if (!data?.viewerSocketId) return
      setPendingJoins((prev) =>
        prev.includes(data.viewerSocketId)
          ? prev
          : [...prev, data.viewerSocketId]
      )
    }

    socket.on('join-request', handleJoinRequest)
    return () => {
      socket.off('join-request', handleJoinRequest)
    }
  }, [socket, isHost])

  // 所有用户监听房间模式切换
  useEffect(() => {
    if (!socket) return

    const handleRoomModeChanged = (data: {
      mode: 'screen-share' | 'watch-together'
    }) => {
      setMode(data.mode)
    }

    socket.on('room-mode-changed', handleRoomModeChanged)
    return () => {
      socket.off('room-mode-changed', handleRoomModeChanged)
    }
  }, [socket, setMode])

  const removePendingJoin = useCallback((viewerSocketId: string) => {
    setPendingJoins((prev) => prev.filter((id) => id !== viewerSocketId))
  }, [])

  const respondJoin = useCallback(
    (viewerSocketId: string, approve: boolean) => {
      if (!socket || !viewerSocketId) return
      removePendingJoin(viewerSocketId)
      socket.emit(
        approve ? 'approve-join' : 'reject-join',
        { viewerSocketId },
        (response: { success: boolean; message?: string }) => {
          if (response.success) {
            if (approve) message.success(t('已允许加入'))
            else message.info(t('已拒绝加入'))
          } else {
            message.error(response.message || t('操作失败'))
          }
        }
      )
    },
    [removePendingJoin, socket]
  )

  const handleApproveJoin = useCallback(
    (viewerSocketId: string) => respondJoin(viewerSocketId, true),
    [respondJoin]
  )

  const handleRejectJoin = useCallback(
    (viewerSocketId: string) => respondJoin(viewerSocketId, false),
    [respondJoin]
  )

  // 三类申请统一走 useRequestChannel；房主审批，观众等待回应
  const {
    request: seekRequest,
    approve: handleAcceptSeek,
    reject: handleRejectSeek,
    clear: clearSeekRequest,
    sendRequest: sendSeekRequest,
  } = seekChannel
  const {
    request: pauseRequest,
    approve: handleAcceptPause,
    reject: handleRejectPause,
    clear: clearPauseRequest,
    pending: pausePending,
    sendRequest: handleRequestPause,
  } = pauseChannel
  const {
    request: playRequest,
    approve: handleAcceptPlay,
    reject: handleRejectPlay,
    clear: clearPlayRequest,
    pending: playPending,
    sendRequest: handleRequestPlay,
  } = playChannel

  // 跳转申请需合法目标时间
  const handleRequestSeek = useCallback(
    (time: number) => {
      if (!Number.isFinite(time)) return
      sendSeekRequest({ time })
    },
    [sendSeekRequest]
  )

  const handleSync = useCallback(() => {
    if (!isHost) return
    forceSync()
  }, [isHost, forceSync])

  const handleReload = useCallback(() => {
    if (isHost && watchTogether.sourceType === 'bilibili') {
      void reloadBilibili()
      return
    }
    if (!videoRef.current) return
    void reloadVideo(videoRef.current)
  }, [isHost, watchTogether.sourceType, reloadBilibili, reloadVideo, videoRef])

  const settingsAnchorRef = useRef<HTMLDivElement | null>(null)
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!settingsOpen) return
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      // portal 菜单内的点击不关闭设置面板
      if (target instanceof Element && target.closest?.('[data-portal-menu]')) {
        return
      }
      if (
        settingsOpen &&
        settingsAnchorRef.current &&
        !settingsAnchorRef.current.contains(target) &&
        settingsButtonRef.current &&
        !settingsButtonRef.current.contains(target)
      ) {
        setSettingsOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSettingsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [settingsOpen, slots])

  // 双击控制键开关评论区侧边栏；仅全屏生效，避免非全屏误触浏览器菜单
  const commentDockHotkey = usePlayerPrefsStore((s) => s.commentDockHotkey)
  const setCommentDockHotkey = usePlayerPrefsStore(
    (s) => s.setCommentDockHotkey
  )
  const commentDockEdgeHover = usePlayerPrefsStore(
    (s) => s.commentDockEdgeHover
  )
  const setCommentDockEdgeHover = usePlayerPrefsStore(
    (s) => s.setCommentDockEdgeHover
  )
  const [commentDockPinned, setCommentDockPinned] = useState(false)

  // 退全屏解除钉住；全屏状态由外部驱动，此处同步响应
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 全屏退出事件驱动
    if (!isFullscreen) setCommentDockPinned(false)
  }, [isFullscreen])

  // 400ms 内两次按下同一控制键视为双击；单击不 preventDefault，不影响组合键
  useEffect(() => {
    if (!isFullscreen || commentDockHotkey === 'off') return
    const DOUBLE_PRESS_MS = 400
    let lastPressAt = 0
    let lastKey = ''
    const isTargetKey = (key: string): boolean =>
      (commentDockHotkey === 'ctrl' && key === 'Control') ||
      (commentDockHotkey === 'alt' && key === 'Alt') ||
      (commentDockHotkey === 'shift' && key === 'Shift')

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return
      if (isTargetKey(e.key)) {
        const now = Date.now()
        if (lastKey === e.key && now - lastPressAt <= DOUBLE_PRESS_MS) {
          e.preventDefault()
          lastPressAt = 0
          lastKey = ''
          setCommentDockPinned((v) => !v)
          return
        }
        lastPressAt = now
        lastKey = e.key
        return
      }
      // 按下其他键打断连击
      lastPressAt = 0
      lastKey = ''
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isFullscreen, commentDockHotkey])

  // 快捷键：F 全屏、M 静音、方向键跳转与音量
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName ?? '').toUpperCase()
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (e.key === 'f' || e.key === 'F') {
        handleToggleFullscreen()
        return
      }
      if (e.key === 'm' || e.key === 'M') {
        video.muted = !video.muted
        return
      }
      // 方向键：房主直接切，观众发请求；房主离线时房间跟随服务器时钟，观众不再本地跳转
      const canControl = isHost
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        const cur = video.currentTime
        if (!Number.isFinite(cur)) return
        const target = Math.max(0, cur - 5)
        if (canControl) {
          video.currentTime = target
        } else {
          handleRequestSeek(target)
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        const cur = video.currentTime
        if (!Number.isFinite(cur)) return
        const dur = video.duration
        const target = dur > 0 ? Math.min(dur, cur + 5) : cur + 5
        if (canControl) {
          video.currentTime = target
        } else {
          handleRequestSeek(target)
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        const next = Math.min(1, (video.muted ? 0 : video.volume) + 0.05)
        video.muted = false
        video.volume = next
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        const next = Math.max(0, (video.muted ? 0 : video.volume) - 0.05)
        video.volume = next
      }
    }
    document.addEventListener('keydown', handler)
    return () => {
      document.removeEventListener('keydown', handler)
    }
  }, [
    isHost,
    hostOffline,
    art,
    video,
    handleToggleFullscreen,
    handleRequestSeek,
  ])

  const isPlaying = useVideoPlayingState(video)

  // 用户菜单显式选择倍速：本地已设 playbackRate，这里同步 store 并作为房间基准倍速广播落库
  const handleSelectPlaybackRate = useCallback(
    (rate: number) => {
      if (!isHost || !(rate > 0)) return
      const normalized = Math.round(rate * 1000) / 1000
      setWatchTogether({ playbackRate: normalized })
      sendControl('rate', normalized)
    },
    [isHost, setWatchTogether, sendControl]
  )

  // 移动端播放时保持屏幕常亮（暂停/桌面/页面不可见时自动失效）
  useWakeLock(isPlaying)

  // 房主端审批通知列表
  const requestNotifications: RequestNotificationItem[] = useMemo(() => {
    const list: RequestNotificationItem[] = []
    for (const viewerSocketId of pendingJoins) {
      list.push({
        id: `join-${viewerSocketId}`,
        title: t('观看请求'),
        okText: t('允许'),
        cancelText: t('拒绝'),
        onOk: () => handleApproveJoin(viewerSocketId),
        onCancel: () => handleRejectJoin(viewerSocketId),
        autoCloseMs: 12000,
        content: (
          <>
            {t('有观看者请求加入房间（')}
            <span style={{ color: 'var(--md-sys-color-primary)' }}>
              {viewerSocketId.slice(0, 8)}
            </span>
            {t('），是否允许？')}
          </>
        ),
      })
    }
    // 三类申请共用审批卡片骨架
    const pushViewerRequest = (
      req: PendingApproval | null,
      opts: {
        id: string
        title: string
        onOk: () => void
        onCancel: () => void
        action: (req: PendingApproval) => ReactNode
      }
    ) => {
      if (!req) return
      list.push({
        id: opts.id,
        title: opts.title,
        okText: t('同意'),
        cancelText: t('拒绝'),
        onOk: opts.onOk,
        onCancel: opts.onCancel,
        autoCloseMs: 12000,
        content: (
          <>
            {t('观众')}{' '}
            <span style={{ color: 'var(--md-sys-color-primary)' }}>
              {req.viewerUsernames[0] || req.viewerSocketIds[0].slice(0, 8)}
              {req.viewerSocketIds.length > 1
                ? t(' 等 {{length}} 位观众', {
                    length: req.viewerSocketIds.length,
                  })
                : ''}
            </span>{' '}
            {opts.action(req)}
          </>
        ),
      })
    }

    pushViewerRequest(seekRequest, {
      id: 'seek',
      title: t('跳转申请'),
      onOk: handleAcceptSeek,
      onCancel: handleRejectSeek,
      action: (req) => (
        <>
          {t('申请跳转到')}{' '}
          <span style={{ color: 'var(--md-sys-color-primary)' }}>
            {formatDuration(req.detail.time ?? 0)}
          </span>
        </>
      ),
    })
    pushViewerRequest(pauseRequest, {
      id: 'pause',
      title: t('暂停申请'),
      onOk: handleAcceptPause,
      onCancel: handleRejectPause,
      action: () => t('申请暂停播放'),
    })
    pushViewerRequest(playRequest, {
      id: 'play',
      title: t('播放申请'),
      onOk: handleAcceptPlay,
      onCancel: handleRejectPlay,
      action: () => t('申请继续播放'),
    })
    return list
  }, [
    pendingJoins,
    seekRequest,
    pauseRequest,
    playRequest,
    handleApproveJoin,
    handleRejectJoin,
    handleAcceptSeek,
    handleRejectSeek,
    handleAcceptPause,
    handleRejectPause,
    handleAcceptPlay,
    handleRejectPlay,
  ])

  const handleCloseNotification = useCallback(
    (id: string) => {
      if (id.startsWith('join-')) removePendingJoin(id.slice(5))
      else if (id === 'seek') clearSeekRequest()
      else if (id === 'pause') clearPauseRequest()
      else if (id === 'play') clearPlayRequest()
    },
    [removePendingJoin, clearSeekRequest, clearPauseRequest, clearPlayRequest]
  )

  return (
    <>
      {/* 原生 track 样式，字号按画面高度百分比 */}
      <style>{`
        .zart-stage video::cue {
          background-color: transparent;
          color: #ffffff;
          text-shadow: 0 0 4px rgba(0, 0, 0, 0.9), 0 1px 3px rgba(0, 0, 0, 0.9);
          ${subtitles.subtitleFontFamily ? `font-family: ${subtitles.subtitleFontFamily};` : ''}
        }
      `}</style>

      {/* 弹幕图层（Portal → ArtPlayer layer） */}
      {watchTogether.sourceUrl &&
        createPortal(
          <DanmakuLayer
            ref={danmakuLayerRef}
            videoElement={video}
            enabled={danmakuEnabled}
            opacity={style.opacity}
            displayArea={style.displayArea}
            density={style.advanced.density}
            speed={style.speed}
            scaleWithScreen={style.scaleWithScreen}
            filters={style.filters}
            advancedStyle={style.advanced}
            fontSize={style.fontSize}
            blockKeywords={blockKeywords}
            onDanmakuClick={handleDanmakuClick}
          />,
          slots.danmakuRoot
        )}

      {/* 字幕渲染层：libass 与兼容层分派在 SubtitleLayer 内完成 */}
      {watchTogether.sourceUrl &&
        createPortal(
          <SubtitleLayer
            video={video}
            cues={activeSubtitleCues}
            enabled={subtitles.subtitleEnabled}
            fontScale={subtitles.subtitleFontScale}
            offset={subtitles.subtitleOffset}
            shiftX={subtitles.subtitleShiftX}
            shiftY={subtitles.subtitleShiftY}
            strokeWidth={subtitles.subtitleStrokeWidth}
            shadowBlur={subtitles.subtitleShadowBlur}
            fontFamily={subtitles.subtitleFontFamily}
            track={activeSubtitleTrack}
            trackKey={subtitleTrackKey}
            rendererPreference={subtitleRenderMode.preference}
          />,
          slots.overlayRoot
        )}

      {/* 加载失败重试层 */}
      {loadMovieError &&
        isHost &&
        createPortal(
          <div className="absolute inset-0 z-[60] flex flex-col items-center justify-center gap-4 bg-black/70">
            <div className="text-center">
              <div className="mb-1 text-base font-medium text-white">
                {t('视频加载失败')}
              </div>
              <div className="max-w-md px-6 text-xs text-white/60">
                {loadMovieError}
              </div>
            </div>
            <Button variant="primary" onClick={retryLoadMovie}>
              {t('重试')}
            </Button>
          </div>,
          slots.overlayRoot
        )}

      {/* 播放器内通知（左上角），使用 overlayRoot 让通知始终可见 */}
      {createPortal(
        <div className="pointer-events-none absolute left-4 top-4 z-50 flex flex-col gap-2">
          {playerNotices.map((notice) => (
            <div
              key={notice.id}
              className={cn(
                'pointer-events-auto animate-in slide-in-from-left-2 fade-in font-medium transition-all duration-300',
                'text-white/50'
              )}
              style={{
                fontSize: 'clamp(9px, 1.1vw, 12px)',
                textShadow: '0 1px 2px rgba(0, 0, 0, 0.8)',
              }}
            >
              {notice.text}
            </div>
          ))}
        </div>,
        slots.overlayRoot
      )}

      {/* 解析/重载动画，挂到 panelRoot 避免 layer 被隐藏 */}
      {(isResolving || isReloading) &&
        createPortal(
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {/* attach 进度文案（playsvideo 引擎阶段）；无进度时仅 spinner */}
            {attachProgress ? (
              <div className="flex flex-col items-center gap-3">
                <Spinner size={36} />
                <div className="text-xs text-white/70">
                  {ATTACH_STAGE_LABELS[attachProgress.stage] ??
                    attachProgress.stage}
                  {attachProgress.detail ? ` ${attachProgress.detail}` : ''}
                </div>
              </div>
            ) : (
              <Spinner size={36} />
            )}
          </div>,
          slots.panelRoot
        )}

      {/* 缓冲下载进度（房主与观众共享） */}
      {bufferProgress &&
        createPortal(
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/60 backdrop-blur-sm">
            <div className="flex flex-col items-center gap-2">
              <Spinner size={28} />
              <Text className="text-sm font-medium text-white">
                {t('正在缓冲视频')}
              </Text>
              <Text className="text-xs text-white/60">
                {bufferProgress.title}
              </Text>
            </div>
            <div className="w-64 max-w-[80%]">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full rounded-full bg-white transition-[width] duration-300"
                  style={{
                    width: `${
                      bufferProgress.total > 0
                        ? Math.min(
                            100,
                            (bufferProgress.downloaded / bufferProgress.total) *
                              100
                          )
                        : 0
                    }%`,
                  }}
                />
              </div>
              <div className="mt-2 flex justify-between text-[10px] text-white/50">
                <span>
                  {(bufferProgress.downloaded / 1024 / 1024).toFixed(1)} MB
                </span>
                <span>
                  {bufferProgress.total > 0
                    ? `${(bufferProgress.total / 1024 / 1024).toFixed(1)} MB`
                    : t('未知大小')}
                </span>
              </div>
            </div>
          </div>,
          slots.panelRoot
        )}

      {/* 空源占位（隐藏控制栏） */}
      {!watchTogether.sourceUrl &&
        createPortal(
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black">
            <img
              src="/player-empty.jpg"
              alt={t('等待播放')}
              className="h-32 w-32 rounded-[var(--md-sys-shape-corner)] object-cover"
            />
            <Text className="text-sm text-white">
              {isHost ? t('请在下方添加并播放影片') : t('等待房主播放影片')}
            </Text>
          </div>,
          slots.panelRoot
        )}

      {/* 设置面板锚点，底边与控制栏顶边对齐 */}
      {createPortal(
        <div
          ref={settingsAnchorRef}
          className="absolute"
          style={{ right: 8, bottom: 92 }}
        >
          {settingsOpen && (
            <SettingsPanel
              isHost={isHost}
              danmakuStyle={style}
              subtitleEnabled={subtitles.subtitleEnabled}
              subtitleTracks={subtitles.subtitleTracks}
              activeTrackIndex={subtitles.activeTrackIndex}
              subtitleRendererPreference={subtitleRenderMode.preference}
              subtitleLibassSupported={subtitleRenderMode.supported}
              subtitleFontScale={subtitles.subtitleFontScale}
              subtitleOffset={subtitles.subtitleOffset}
              subtitleShiftX={subtitles.subtitleShiftX}
              subtitleShiftY={subtitles.subtitleShiftY}
              subtitleStrokeWidth={subtitles.subtitleStrokeWidth}
              subtitleShadowBlur={subtitles.subtitleShadowBlur}
              subtitleFontFamily={subtitles.subtitleFontFamily}
              browseMovieId={
                isHost &&
                currentMovieId != null &&
                supportedSubtitleSources.includes(currentMovieSourceType)
                  ? currentMovieId
                  : undefined
              }
              onToggleSubtitles={subtitles.setEnabled}
              onSelectSubtitleTrack={subtitles.setActiveTrack}
              onAddSubtitleUrl={subtitles.addTrackFromUrl}
              onAddSubtitleFile={subtitles.addTrackFromFile}
              onAddSubtitleContent={subtitles.addTrackFromContent}
              onChangeSubtitleRendererPreference={
                subtitleRenderMode.setPreference
              }
              onChangeSubtitleFontScale={subtitles.setFontScale}
              onChangeSubtitleOffset={subtitles.setOffset}
              onChangeSubtitleShiftX={subtitles.setShiftX}
              onChangeSubtitleShiftY={subtitles.setShiftY}
              onChangeSubtitleStrokeWidth={subtitles.setStrokeWidth}
              onChangeSubtitleShadowBlur={subtitles.setShadowBlur}
              onChangeSubtitleFontFamily={subtitles.setFontFamily}
              onAutoSearchSubtitles={
                currentMovieId != null && isHost
                  ? () => subtitles.searchAutoSubtitles(currentMovieId)
                  : undefined
              }
              canAutoSearchSubtitles={
                isHost &&
                currentMovieId != null &&
                supportedSubtitleSources.includes(currentMovieSourceType)
              }
              onListEmbeddedTracks={
                canEnableEmbedded && embeddedSource
                  ? () => subtitles.listEmbeddedTracks(embeddedSource)
                  : undefined
              }
              onExtractEmbeddedTrack={
                canEnableEmbedded && embeddedSource
                  ? (track) =>
                      subtitles.extractEmbeddedTrack(
                        embeddedSource,
                        track,
                        () => videoRef.current?.currentTime ?? null
                      )
                  : undefined
              }
              canLoadEmbeddedSubtitles={canEnableEmbedded}
              onDanmakuStyleChange={setStyle}
              onDanmakuFilterChange={setFilters}
              onDanmakuAdvancedChange={setAdvancedStyle}
              onResetDanmakuStyle={resetStyle}
              commentDockHotkey={commentDockHotkey}
              onCommentDockHotkeyChange={setCommentDockHotkey}
              commentDockEdgeHover={commentDockEdgeHover}
              onCommentDockEdgeHoverChange={setCommentDockEdgeHover}
              onClose={() => setSettingsOpen(false)}
            />
          )}
        </div>,
        slots.panelRoot
      )}

      {/* 自定义底部玻璃拟态控制栏 */}
      {watchTogether.sourceUrl && (
        <PlayerControlBar
          isHost={isHost}
          hostOffline={hostOffline}
          videoRef={videoRef}
          watchTogether={watchTogether}
          isPlaying={isPlaying}
          isFullscreen={isFullscreen}
          onToggleFullscreen={handleToggleFullscreen}
          isWebFullscreen={isWebFullscreen}
          onToggleWebFullscreen={onToggleWebFullscreen}
          danmakuEnabled={danmakuEnabled}
          onToggleDanmaku={handleToggleDanmaku}
          onSendDanmaku={handleSendDanmaku}
          onSync={handleSync}
          onReload={handleReload}
          settingsOpen={settingsOpen}
          onToggleSettings={() => setSettingsOpen((v) => !v)}
          settingsButtonRef={settingsButtonRef}
          onRequestSeek={handleRequestSeek}
          onRequestPause={handleRequestPause}
          onRequestPlay={handleRequestPlay}
          pausePending={pausePending}
          playPending={playPending}
          controlBarVisible={controlBarVisible}
          controlBarHideMode={controlBarHideMode}
          onToggleHideMode={handleToggleHideMode}
          onSelectPlaybackRate={handleSelectPlaybackRate}
        />
      )}

      {/* 视频统计信息（右键菜单） */}
      {/* 本地 CLI 代理时展示代理覆盖后的真实源 */}
      {(() => {
        const isCliOverrideActive =
          !isHost &&
          watchTogether.sourceType === 'bilibili' &&
          viewerCliResolvedSource?.movieId === currentMovieId
        const override = isCliOverrideActive
          ? viewerCliResolvedSource.resolved
          : null
        const statsFormat =
          override?.format === 'dash' || override?.format === 'mp4'
            ? override.format
            : watchTogether.format === 'dash' || watchTogether.format === 'mp4'
              ? watchTogether.format
              : undefined
        return (
          <VideoStatsMenu
            videoElement={video}
            sourceType={
              watchTogether.sourceType === 'bilibili' ? 'bilibili' : 'custom'
            }
            videoCodec={override?.videoCodec ?? watchTogether.videoCodec}
            sourceUrl={override?.videoUrl ?? watchTogether.sourceUrl}
            currentQuality={override?.currentQn ?? currentQuality}
            availableQualities={override?.acceptQuality ?? availableQualities}
            format={statsFormat}
            directLink={isDirectPlayback(watchTogether, currentMovie)}
          />
        )
      })()}

      {/* 全屏评论区侧边栏：右缘滑出，仅全屏挂载 */}
      {(isFullscreen || Boolean(isWebFullscreen)) && (
        <FullscreenCommentDock
          socket={socket}
          roomId={roomId}
          stageRef={stageRef}
          pinned={commentDockPinned}
          edgeHover={commentDockEdgeHover}
        />
      )}

      <RequestNotification
        items={requestNotifications}
        onClose={handleCloseNotification}
      />
    </>
  )
}
