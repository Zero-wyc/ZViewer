/**
 * WebRTC 屏幕共享房主端：采集混音、本地预览、控制栏
 * 设置卡片渲染在 RoomPage 控制区，本页通过 useShareSettingsBridge 发布状态与动作
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Monitor,
  Copy,
  ExternalLink,
  EyeOff,
  Settings2,
  ChevronRight,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/Button'
import { Space } from '@/components/ui/Space'
import { Text, Paragraph } from '@/components/ui/Typography'
import { Tag } from '@/components/ui/Tag'
import { ConfirmModal } from '@/components/ui/Modal'
import { LiveArtPlayer } from '@/modules/art-player'
import { useSocket } from '@/hooks/useSocket'
import { useControlBarAutoHide } from '@/hooks/useControlBarAutoHide'
import { useRoomStore } from '@/store/roomStore'
import { AnnotationLayer } from '@/components/AnnotationLayer'
import { message } from '@/components/ui/message'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import { usePiikShareHost } from '@/modules/piik-share/usePiikShareHost'
import { desktopShellOrigin } from '@/modules/piik-share/desktop-video'
import { CaptureSettingsDialog } from '@/modules/piik-share/CaptureSettingsDialog'
import {
  capturePrefsSummary,
  loadCapturePrefs,
  saveCapturePrefs,
  type CapturePrefs,
} from '@/modules/piik-share/capture-prefs'
import { createCaptureFrameMeter } from '../utils/frameMeter'
import { parameterOverrideText } from '../utils/shareMessages'
import {
  loadMediaSettings,
  saveMediaSettings,
  type CaptureSource,
  type WebrtcShareMediaSettings,
} from '../utils/mediaSettingsStorage'
import { browserCameras, type CaptureDevice } from '../core/capture-devices'
import { maxFramerateForResolution } from '../utils/frame-rate'
import type { ShareEdgeStats } from '../core/edge-stats'
import {
  QUALITY_PRESETS,
  type QualityPresetId,
  type ResolutionPreset,
} from '../constants'
import { ShareSettingsCard } from './ShareSettingsCard'
import {
  useShareSettingsBridge,
  type ShareSettingsActions,
  type ShareSettingsCapture,
} from '../store/shareSettingsBridge'
import { ShareControlsBar } from './ShareControlsBar'
import { SharingPausedOverlay } from './SharingPausedOverlay'
import type { RoomModeChangedPayload } from '../types'
import { t } from '@/i18n'

/**
 * 开始共享卡片的底衬：玻璃透明度调低时垫一层固定浓度的 surface-container
 * 用 background-image 承载纯色，因为 rgba() 的 legacy 语法放不进 max()
 */
const STAGE_CARD_BASE_WASH = `linear-gradient(rgba(var(--md-sys-color-surface-container-rgb), 0.85), rgba(var(--md-sys-color-surface-container-rgb), 0.85))`

interface WebrtcSharePageProps {
  className?: string
  style?: React.CSSProperties
  onStatsEdgesChange?: (edges: ShareEdgeStats[]) => void
  /** 采集实测帧率变化回调，提升到 RoomPage 供 SharingStatusPanel 显示 */
  onCaptureFpsChange?: (fps: number | null) => void
  /** 媒体走向变化回调（直连 / 服务端转发），供统计面板标注 */
  onSharingModeChange?: (mode: 'direct' | 'relay') => void
}

function WebrtcSharePage({
  className,
  style,
  onStatsEdgesChange,
  onCaptureFpsChange,
  onSharingModeChange,
}: WebrtcSharePageProps) {
  const { socket, connected } = useSocket()
  const setMode = useRoomStore((state) => state.setMode)
  const setIsSharing = useRoomStore((state) => state.setIsSharing)
  const roomId = useRoomStore((state) => state.roomId)
  const currentRoomId = roomId ?? ''

  // 媒体设置进房恢复、变更写回；所有参数放在一个 state 对象里，
  // 避免档位一次改多项时从 ref 读到旧值
  const [savedSettings] = useState(loadMediaSettings)
  const copy = useCopyToClipboard()
  const [settings, setSettings] =
    useState<WebrtcShareMediaSettings>(savedSettings)
  const settingsRef = useRef<WebrtcShareMediaSettings>(savedSettings)
  useEffect(() => {
    settingsRef.current = settings
    saveMediaSettings(settings)
  }, [settings])

  /** 改设置并同步返回合并结果：ref 立即更新给会话，state 只负责渲染 */
  const commitSettings = useCallback(
    (patch: Partial<WebrtcShareMediaSettings>): WebrtcShareMediaSettings => {
      const next = { ...settingsRef.current, ...patch }
      settingsRef.current = next
      setSettings(next)
      return next
    },
    []
  )

  const [closing, setClosing] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [starting, setStarting] = useState(false)
  const [switchingResolution, setSwitchingResolution] = useState(false)
  const [switchingSource, setSwitchingSource] = useState(false)
  /** 可选摄像头（enumerateDevices 的结果，未授权时 label 为空） */
  const [cameras, setCameras] = useState<CaptureDevice[]>([])
  /** 桌面壳里的捕获设置：画面/声音来源与采集参数，持久化在 localStorage。 */
  const [capturePrefs, setCapturePrefs] =
    useState<CapturePrefs>(loadCapturePrefs)
  const [captureDialogOpen, setCaptureDialogOpen] = useState(false)
  /** 共享中改捕获设置后正在重采：入口显示「正在应用」并禁用，防连点。 */
  const [captureApplying, setCaptureApplying] = useState(false)
  /** 在桌面壳里：捕获由壳完成，原来的 iframe 提示换成捕获设置入口。 */
  const inDesktopShell = useMemo(() => desktopShellOrigin() !== null, [])

  const localVideoRef = useRef<HTMLVideoElement | null>(null)
  const [localVideoVersion, setLocalVideoVersion] = useState(0)
  const handleLocalVideoReady = useCallback((node: HTMLVideoElement | null) => {
    const prev = localVideoRef.current
    localVideoRef.current = node
    if (node && !prev) setLocalVideoVersion((v) => v + 1)
  }, [])
  const handleStreamEndedRef = useRef<() => void>(() => {})

  const {
    sharing: isSharing,
    paused: isPaused,
    peerCount,
    viewerCount,
    edges: statsEdges,
    sharingMode,
    parameterOverride,
    previewStream,
    error,
    start,
    stop,
    setPaused,
    setMicrophone,
    applyProfile,
    switchResolution,
    switchCaptureSource,
    autoDowngrade,
  } = usePiikShareHost({
    roomId: currentRoomId,
    videoRef: localVideoRef,
    videoVersion: localVideoVersion,
    onStreamEnded: () => handleStreamEndedRef.current(),
    capturePrefs,
  })

  const stopSharing = useCallback(() => {
    stop()
  }, [stop])

  const handleStreamEnded = useCallback(() => {
    const source = settingsRef.current.captureSource
    // 采集被系统级停止（原生悬浮条、窗口关闭、摄像头断开），留日志供排障
    console.warn('[share] capture ended', { source })
    stopSharing()
    // 只停共享，不关房间：房间内可能还挂着一起看/一起听会话
    message.warning(
      source === 'camera'
        ? t('摄像头已断开，共享已停止')
        : t('共享已停止，房间仍保留')
    )
  }, [stopSharing])

  useEffect(() => {
    handleStreamEndedRef.current = handleStreamEnded
  }, [handleStreamEnded])

  const handleRoomClosed = useCallback(() => {
    // 提示与退房导航由 RoomPage 统一处理，这里只做即时清理
    setClosing(true)
    stopSharing()
  }, [stopSharing])

  const handleRoomModeChanged = useCallback(
    (data: RoomModeChangedPayload) => {
      setMode(data.mode)
      if (data.mode === 'watch-together') stopSharing()
    },
    [setMode, stopSharing]
  )

  // 房间生命周期只订 room-closed 与 room-mode-changed，信令走 share 单一通道
  useEffect(() => {
    if (!socket) return
    socket.on('room-closed', handleRoomClosed)
    socket.on('room-mode-changed', handleRoomModeChanged)
    return () => {
      socket.off('room-closed', handleRoomClosed)
      socket.off('room-mode-changed', handleRoomModeChanged)
    }
  }, [socket, handleRoomClosed, handleRoomModeChanged])

  const handleStopSharing = useCallback(() => {
    stopSharing()
  }, [stopSharing])

  const handleClearAnnotations = useCallback(() => {
    if (!socket || !currentRoomId) return
    socket.emit(
      'clear-annotations',
      { roomId: currentRoomId },
      (response: { success: boolean; message?: string }) => {
        if (!response.success)
          message.error(response.message ?? t('清空批注失败'))
      }
    )
  }, [socket, currentRoomId])

  const handleCopy = useCallback(() => {
    void copy(`${window.location.origin}/room/${currentRoomId}`, {
      successMessage: t('观看链接已复制'),
    })
  }, [copy, currentRoomId])

  const handleCopyError = useCallback(() => {
    const text = error
    if (!text) return
    void copy(text, {
      successMessage: t('错误详情已复制，可粘贴给管理员'),
      errorMessage: t('复制失败，请手动选择文本复制'),
    })
  }, [copy, error])

  const inIframe = (() => {
    try {
      return window.self !== window.top
    } catch {
      return true
    }
  })()

  const handleOpenInNewWindow = useCallback(() => {
    window.open(window.location.href, '_blank', 'noopener,noreferrer')
  }, [])

  const handleTogglePause = useCallback(() => {
    setPaused(!isPaused)
  }, [isPaused, setPaused])
  /**
   * 只暂停本机预览：把预览 <video> 停住即可，采集轨与发送轨都不动，
   * 观众端照常收流。共享暂停（setPaused）才是真的停发。
   */
  const [previewPaused, setPreviewPaused] = useState(false)

  const handleTogglePreview = useCallback(() => {
    setPreviewPaused((value) => !value)
  }, [])

  // 暂停预览只操作 video 元素；播放器或新流挂载时可能自动 play，
  // 因此暂停期间要持续压住 play 事件。
  useEffect(() => {
    if (!isSharing) return
    const video = localVideoRef.current
    if (!video) return
    if (!previewPaused) {
      void video.play().catch(() => {})
      return
    }
    const keepPaused = () => video.pause()
    keepPaused()
    video.addEventListener('play', keepPaused)
    return () => video.removeEventListener('play', keepPaused)
  }, [isSharing, previewPaused, previewStream, localVideoVersion])

  const handleStart = useCallback(async () => {
    if (starting) return
    setStarting(true)
    // 每次开播都从「预览在跑」开始，不能带着上一轮的暂停状态进来。
    setPreviewPaused(false)
    try {
      await start(settingsRef.current)
    } finally {
      setStarting(false)
    }
  }, [start, starting])

  const handleRefresh = useCallback(async () => {
    stopSharing()
    await handleStart()
  }, [stopSharing, handleStart])

  // 分辨率切换：未共享时只记录，共享中重下发采集约束并热替换 sender track
  // 分辨率锁死帧率上限（2K=144 / 4K=64），切换时先夹帧率，否则采集被拒绝
  // 失败时回滚档位
  const handleResolutionChange = useCallback(
    async (next: ResolutionPreset) => {
      if (next === settingsRef.current.resolutionPreset) return
      const previous = settingsRef.current
      const frameRate = Math.min(
        previous.frameRate,
        maxFramerateForResolution(next)
      )
      if (!isSharing) {
        commitSettings({ resolutionPreset: next, frameRate })
        return
      }
      const pending = commitSettings({ resolutionPreset: next, frameRate })
      setSwitchingResolution(true)
      try {
        const ok = await switchResolution(pending)
        if (!ok) {
          await switchResolution(commitSettings(previous))
          message.error(t('分辨率切换失败，已保留原分辨率'))
          return
        }
        message.success(t('分辨率已切换'))
      } finally {
        setSwitchingResolution(false)
      }
    },
    [isSharing, switchResolution, commitSettings]
  )

  // 帧率热更新：改的是编码参数，不重采集、不重协商
  const handleFrameRateSettingChange = useCallback(
    (next: number) => {
      const pending = commitSettings({ frameRate: next })
      if (isSharing) void applyProfile(pending)
    },
    [isSharing, applyProfile, commitSettings]
  )

  // 画面偏好与音频码率都只改编码参数：不重采集、不重协商，共享中即时生效
  const handleDegradationChange = useCallback(
    (preference: RTCDegradationPreference) => {
      const pending = commitSettings({ degradationPreference: preference })
      if (isSharing) void applyProfile(pending)
    },
    [isSharing, applyProfile, commitSettings]
  )

  const handleAudioBitrateChange = useCallback(
    (bitrate: number) => {
      const pending = commitSettings({ maxAudioBitrate: bitrate })
      if (isSharing) void applyProfile(pending)
    },
    [isSharing, applyProfile, commitSettings]
  )

  // 一键档位：分辨率变了要重采集，只变帧率则改编码参数
  const handlePresetChange = useCallback(
    async (id: QualityPresetId) => {
      const preset = QUALITY_PRESETS.find((item) => item.id === id)
      if (!preset || switchingResolution) return
      if (preset.resolutionPreset !== settingsRef.current.resolutionPreset) {
        commitSettings({ frameRate: preset.frameRate })
        await handleResolutionChange(preset.resolutionPreset)
        return
      }
      const pending = commitSettings({
        frameRate: preset.frameRate,
        resolutionPreset: preset.resolutionPreset,
      })
      if (isSharing) void applyProfile(pending)
    },
    [
      isSharing,
      applyProfile,
      commitSettings,
      handleResolutionChange,
      switchingResolution,
    ]
  )

  // 麦克风是混进同一条音轨的，共享中可以直接开关；系统声必须重新采集
  const handleMicrophoneChange = useCallback(
    (enabled: boolean) => {
      commitSettings({ shareMicrophone: enabled })
      if (isSharing) void setMicrophone(enabled)
    },
    [isSharing, setMicrophone, commitSettings]
  )

  /**
   * 「共享系统音频」开关与捕获设置里的声音来源说的是同一件事，
   * 两处都要写：开关决定卡片上的状态，声音来源决定壳实际采集什么。
   * 只改一处的话，开关显示关了、请求里还是 exclude-self，用户看到的就是自相矛盾。
   */
  const handleSystemAudioChange = useCallback(
    (enabled: boolean) => {
      commitSettings({ shareSystemAudio: enabled })
      if (!inDesktopShell) return
      if (enabled) {
        if (capturePrefs.audio.mode !== 'none') return
        setCapturePrefs(
          saveCapturePrefs({
            ...capturePrefs,
            audio: {
              ...capturePrefs.audio,
              mode: 'exclude-self',
              pid: 0,
              pids: [],
            },
          })
        )
        return
      }
      if (capturePrefs.audio.mode === 'none') return
      setCapturePrefs(
        saveCapturePrefs({
          ...capturePrefs,
          audio: { ...capturePrefs.audio, mode: 'none', pid: 0, pids: [] },
        })
      )
    },
    [commitSettings, inDesktopShell, capturePrefs]
  )

  /**
   * 保存捕获设置：写盘 + 同步声音开关，然后关框。
   *
   * 共享中要立刻按新设置重采一次：画面来源、声音来源、采集参数都在请求里，
   * 不改就走旧流，观众看到的是用户已经放弃的画面。重采走 `replaceTrack`，
   * 观众端不重协商；失败保留原画面，不做「黑着也算成功」的静默降级。
   */
  const handleCapturePrefsSave = useCallback(
    async (next: CapturePrefs) => {
      const saved = saveCapturePrefs(next)
      setCapturePrefs(saved)
      commitSettings({ shareSystemAudio: saved.audio.mode !== 'none' })
      setCaptureDialogOpen(false)
      // 摄像头模式不吃这些参数（那是浏览器 getDisplayMedia/设备采集），别白重采一次
      if (!isSharing || settingsRef.current.captureSource === 'camera') return
      setCaptureApplying(true)
      try {
        const ok = await switchCaptureSource(settingsRef.current, saved)
        if (ok) {
          message.success(t('捕获设置已生效'))
          return
        }
        message.error(t('捕获设置应用失败，已保留原画面'))
      } finally {
        setCaptureApplying(false)
      }
    },
    [commitSettings, isSharing, switchCaptureSource]
  )

  // 进房间时把卡片上的开关对齐到已保存的声音来源（老版本可能只存了开关）。
  useEffect(() => {
    if (!inDesktopShell) return
    const stored = loadCapturePrefs()
    const wantsAudio = stored.audio.mode !== 'none'
    if (wantsAudio === settingsRef.current.shareSystemAudio) return
    commitSettings({ shareSystemAudio: wantsAudio })
  }, [inDesktopShell, commitSettings])

  /** 页面顶部那一行的当前选择摘要。 */
  const captureSummary = useMemo(() => {
    const summary = capturePrefsSummary(capturePrefs)
    const audio = t(summary.audio)
    const count =
      capturePrefs.audio.mode === 'exclude-process'
        ? capturePrefs.audio.pids.length
        : 0
    return t('画面：{{video}} ｜ 声音：{{audio}}', {
      video: t(summary.video),
      audio:
        count > 1
          ? t('{{label}}（{{count}} 个）', { label: audio, count })
          : audio,
    })
  }, [capturePrefs])

  // 只在选摄像头时枚举：enumerateDevices 不触发权限，未授权时 label 是空串
  useEffect(() => {
    if (settings.captureSource !== 'camera') return
    let cancelled = false
    void browserCameras()
      .then((list) => {
        if (!cancelled) setCameras(list)
      })
      .catch(() => {
        if (!cancelled) setCameras([])
      })
    return () => {
      cancelled = true
    }
  }, [settings.captureSource])

  /**
   * 换采集源 / 摄像头：共享中走 switchSource 替换 track，不重协商
   * 失败时回滚设置，避免界面与实际画面不一致
   */
  const applyCaptureSource = useCallback(
    async (patch: Partial<WebrtcShareMediaSettings>, failureText: string) => {
      const previous = settingsRef.current
      const pending = commitSettings(patch)
      if (!isSharing) return
      setSwitchingSource(true)
      try {
        const ok = await switchCaptureSource(pending)
        if (!ok) {
          commitSettings(previous)
          message.error(t(failureText))
        }
      } finally {
        setSwitchingSource(false)
      }
    },
    [commitSettings, isSharing, switchCaptureSource]
  )

  const handleCaptureSourceChange = useCallback(
    (source: CaptureSource) => {
      if (source === settingsRef.current.captureSource) return
      void applyCaptureSource(
        { captureSource: source },
        t('切换采集源失败，已保留原画面')
      )
    },
    [applyCaptureSource]
  )

  const handleCameraDeviceChange = useCallback(
    (deviceId: string) => {
      if (deviceId === settingsRef.current.cameraDeviceId) return
      void applyCaptureSource(
        { cameraDeviceId: deviceId },
        t('切换摄像头失败，已保留原画面')
      )
    },
    [applyCaptureSource]
  )

  useEffect(() => {
    onStatsEdgesChange?.(statsEdges)
  }, [statsEdges, onStatsEdgesChange])

  // 采集实测帧率：MediaStreamTrackProcessor 纯数帧，与观众端发送帧率分开显示
  // 采集低是捕获问题，采集高发送低是编码丢帧
  const [captureFps, setCaptureFps] = useState<number | null>(null)
  useEffect(() => {
    if (!previewStream) return
    const videoTrack = previewStream.getVideoTracks()[0]
    if (!videoTrack) return
    const meter = createCaptureFrameMeter(videoTrack)
    if (!meter) return
    const timer = window.setInterval(() => {
      const fps = meter.sample()
      if (fps !== undefined) setCaptureFps(fps)
    }, 1000)
    return () => {
      window.clearInterval(timer)
      meter.stop()
      // 流停止时清零采样值
      setCaptureFps(null)
    }
  }, [previewStream])

  useEffect(() => {
    onCaptureFpsChange?.(captureFps)
  }, [captureFps, onCaptureFpsChange])

  // 同一次自动降档只提示一遍，state 采样每 2 秒会重复同一个值
  const notifiedDowngradeRef = useRef('')
  useEffect(() => {
    if (!autoDowngrade) return
    const key = `${autoDowngrade.width}x${autoDowngrade.height}@${autoDowngrade.frameRate}`
    if (notifiedDowngradeRef.current === key) return
    notifiedDowngradeRef.current = key
    message.warning(
      t('编码跟不上，已自动降到 {{value}}', {
        value: `${autoDowngrade.width} × ${autoDowngrade.height} · ${autoDowngrade.frameRate} fps`,
      }),
      { duration: 8000 }
    )
  }, [autoDowngrade])

  useEffect(() => {
    onSharingModeChange?.(sharingMode)
  }, [sharingMode, onSharingModeChange])

  // 共享中的错误要浮出来：开始卡片已不在，share.start 被拒会变成无声失败
  useEffect(() => {
    if (!isSharing || !error) return
    message.error(error ?? t('共享出错，请重新开始共享'))
  }, [error, isSharing])

  useEffect(() => {
    setIsSharing(isSharing)
  }, [isSharing, setIsSharing])

  // 设置卡片在 RoomPage 控制区渲染，经桥共享；动作集合引用保持恒定，
  // 避免统计刷新时向 store 发布新 binding 触发卡片重渲染
  const actionsRef = useRef({
    handlePresetChange,
    handleResolutionChange,
    handleFrameRateSettingChange,
    handleDegradationChange,
    handleAudioBitrateChange,
    handleSystemAudioChange,
    handleMicrophoneChange,
    handleCaptureSourceChange,
    handleCameraDeviceChange,
  })
  useEffect(() => {
    actionsRef.current = {
      handlePresetChange,
      handleResolutionChange,
      handleFrameRateSettingChange,
      handleDegradationChange,
      handleAudioBitrateChange,
      handleSystemAudioChange,
      handleMicrophoneChange,
      handleCaptureSourceChange,
      handleCameraDeviceChange,
    }
  })

  const shareSettingsActions = useMemo<ShareSettingsActions>(
    () => ({
      onPresetChange: (id) => void actionsRef.current.handlePresetChange(id),
      onResolutionChange: (preset) =>
        void actionsRef.current.handleResolutionChange(preset),
      onFrameRateChange: (fps) =>
        actionsRef.current.handleFrameRateSettingChange(fps),
      onDegradationChange: (preference) =>
        actionsRef.current.handleDegradationChange(preference),
      onAudioBitrateChange: (bitrate) =>
        actionsRef.current.handleAudioBitrateChange(bitrate),
      onSystemAudioChange: (enabled) =>
        actionsRef.current.handleSystemAudioChange(enabled),
      onMicrophoneChange: (enabled) =>
        actionsRef.current.handleMicrophoneChange(enabled),
      onCaptureSourceChange: (source) =>
        actionsRef.current.handleCaptureSourceChange(source),
      onCameraDeviceChange: (deviceId) =>
        actionsRef.current.handleCameraDeviceChange(deviceId),
    }),
    []
  )

  /**
   * 控制栏显隐：与 OBS 推流（PlayerChrome）同一套规则——
   * 静止 5s 自动收起；点画面（video/canvas）在可见/隐藏之间切换；
   * 鼠标移出画面立即收起；移动端默认隐藏、轻点画面唤出。
   * 批注画布正在接收指针时不算「点播放器」，否则画一笔就把控制栏收掉。
   */
  const stageRef = useRef<HTMLDivElement | null>(null)
  const resolveControlInteraction = useCallback(
    (target: EventTarget | null, kind: 'move' | 'down') => {
      const el = target instanceof Element ? target : null
      if (el?.closest('.vc-container')) return 'normal'
      if (el?.closest('[data-annotation-canvas]')) return 'normal'
      if (kind === 'down' && el?.closest('video, canvas')) return 'toggle'
      return 'normal'
    },
    []
  )
  const controlBarVisible = useControlBarAutoHide(stageRef, {
    // 未在共享（正在选采集源/参数）时不要自动收起，表单要一直可操作
    disabled: !isSharing,
    resolveInteraction: resolveControlInteraction,
  })

  const publishShareSettings = useShareSettingsBridge((state) => state.publish)
  const clearShareSettings = useShareSettingsBridge((state) => state.clear)

  // 捕获设置只属于桌面壳：浏览器里没有原生采集能力，卡片不该出现这一项，
  // 非壳环境（captureEntry 为 null）卡片就不渲染它。
  const captureEntry = useMemo<ShareSettingsCapture | null>(
    () =>
      inDesktopShell
        ? {
            summary: captureSummary,
            open: () => {
              console.info('[capture] entry open requested')
              setCaptureDialogOpen(true)
            },
            applying: captureApplying,
          }
        : null,
    [inDesktopShell, captureSummary, captureApplying]
  )

  useEffect(() => {
    publishShareSettings({
      settings,
      isSharing,
      switchingResolution,
      switchingSource,
      cameras,
      actions: shareSettingsActions,
      capture: captureEntry,
    })
  }, [
    publishShareSettings,
    settings,
    isSharing,
    switchingResolution,
    switchingSource,
    cameras,
    shareSettingsActions,
    captureEntry,
  ])

  // 卸载时撤下绑定，避免卡片保留上一场共享的动作
  useEffect(() => () => clearShareSettings(), [clearShareSettings])

  const errorText = error
  const overrideText = parameterOverrideText(parameterOverride)

  if (!currentRoomId) {
    return (
      <div
        className={cn('flex h-full items-center justify-center p-6', className)}
        style={style}
      >
        <Paragraph type="secondary">
          {t('房间号不存在，请重新创建房间')}
        </Paragraph>
      </div>
    )
  }

  return (
    <div
      ref={stageRef}
      className={cn('relative h-full w-full', className)}
      style={style}
    >
      {isSharing ? (
        <>
          <div
            className="h-full w-full"
            style={{ opacity: isPaused ? 0.6 : previewPaused ? 0.85 : 1 }}
          >
            <LiveArtPlayer
              muted
              showControls={false}
              onVideoReady={handleLocalVideoReady}
            />
          </div>
          <AnnotationLayer socket={socket} roomId={currentRoomId} readOnly />
          <SharingPausedOverlay visible={isPaused} />
          {previewPaused && (
            <div
              className="pointer-events-none absolute left-4 top-4 z-10 flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs shadow-sm"
              style={{
                border: '1px solid var(--md-sys-color-outline-variant)',
                backgroundColor: 'var(--glass-bg)',
                color: 'var(--md-sys-color-on-surface-variant)',
                backdropFilter: 'blur(var(--glass-blur-strong))',
                WebkitBackdropFilter: 'blur(var(--glass-blur-strong))',
              }}
            >
              <EyeOff className="h-3.5 w-3.5" />
              {t('预览已暂停，观众仍在观看')}
            </div>
          )}
          {overrideText && (
            <div
              className="pointer-events-none absolute left-1/2 top-4 z-10 -translate-x-1/2 rounded-full px-3 py-1.5 text-xs shadow-sm"
              style={{
                border: '1px solid var(--md-sys-color-outline-variant)',
                backgroundColor: 'var(--glass-bg)',
                color: 'var(--md-sys-color-on-surface-variant)',
                backdropFilter: 'blur(var(--glass-blur-strong))',
                WebkitBackdropFilter: 'blur(var(--glass-blur-strong))',
              }}
            >
              {overrideText}
            </div>
          )}
          <ShareControlsBar
            visible={controlBarVisible}
            isPaused={isPaused}
            previewPaused={previewPaused}
            connected={connected}
            viewerCount={viewerCount}
            connectionCount={peerCount}
            relaying={sharingMode === 'relay'}
            closing={closing}
            onTogglePause={handleTogglePause}
            onTogglePreview={handleTogglePreview}
            onCopyLink={handleCopy}
            onClearAnnotations={handleClearAnnotations}
            onClose={() => setConfirmClose(true)}
            onRefresh={handleRefresh}
          />
        </>
      ) : (
        <div className="flex h-full min-h-0 flex-col items-center justify-start gap-5 overflow-y-auto p-6 pt-20">
          {errorText && (
            <div
              className="relative w-full max-w-2xl shrink-0 rounded-xl border px-4 py-3 text-xs"
              style={{
                borderColor: 'var(--md-sys-color-error-container)',
                backgroundColor: 'var(--md-sys-color-error-container)',
              }}
            >
              <Paragraph
                type="danger"
                className="m-0 whitespace-pre-line pr-8 text-xs"
              >
                {errorText}
              </Paragraph>
              <button
                type="button"
                onClick={handleCopyError}
                className="absolute right-2 top-2 rounded p-1 opacity-70 hover:opacity-100"
                style={{
                  color: 'var(--md-sys-color-on-error-container)',
                  backgroundColor: 'transparent',
                }}
                title={t('复制错误详情')}
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* 这一行压在视频黑底上：必须用实底 + 高对比文字，别用低层表面的半透明色，
              否则浅色主题下灰字配深底、深色主题下深字配深底都会糊在一起。 */}
          {inDesktopShell ? (
            <button
              type="button"
              onClick={() => setCaptureDialogOpen(true)}
              className="flex w-full max-w-2xl shrink-0 items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left shadow-sm transition-colors hover:brightness-105"
              style={{
                borderColor: 'var(--md-sys-color-outline)',
                backgroundColor: 'var(--md-sys-color-surface-container-high)',
                color: 'var(--md-sys-color-on-surface)',
              }}
              title={t('捕获设置')}
              aria-label={t('捕获设置')}
            >
              <Settings2 className="h-4 w-4 shrink-0 text-[var(--md-sys-color-primary)]" />
              <span className="shrink-0 text-sm font-semibold">
                {t('捕获设置')}
              </span>
              <span className="min-w-0 flex-1 truncate text-xs font-medium opacity-80">
                {captureSummary}
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 opacity-70" />
            </button>
          ) : (
            inIframe && (
              <div
                className="w-full max-w-2xl shrink-0 rounded-xl border px-4 py-3 text-xs"
                style={{
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  backgroundColor: 'var(--md-sys-color-tertiary-container)',
                }}
              >
                <Paragraph type="secondary" className="m-0 mb-2 text-xs">
                  {t(
                    '检测到当前页面运行在嵌入式预览（iframe）环境中，屏幕共享功能可能被浏览器限制。建议在新窗口中打开本页面：'
                  )}
                </Paragraph>
                <Button
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  icon={<ExternalLink className="h-3.5 w-3.5" />}
                  onClick={handleOpenInNewWindow}
                >
                  {t('在新窗口打开')}
                </Button>
              </div>
            )
          )}

          {/* 卡片限高，设置区滚动，保证「开始共享」始终可见；滚动条隐藏但滚轮可用 */}
          <div
            className="glass-card flex max-h-full w-full max-w-2xl flex-col rounded-2xl border p-6 shadow-sm"
            style={{
              borderColor:
                'color-mix(in srgb, var(--md-sys-color-outline) 30%, transparent)',
              backgroundColor: 'var(--glass-bg)',
              backgroundImage: STAGE_CARD_BASE_WASH,
              backdropFilter: 'blur(var(--glass-blur-strong))',
              WebkitBackdropFilter: 'blur(var(--glass-blur-strong))',
            }}
          >
            <div className="mb-4 flex shrink-0 items-center justify-between">
              <Space align="center" size="sm">
                <Monitor className="h-5 w-5 text-[var(--md-sys-color-primary)]" />
                <Text className="text-base font-semibold">
                  {t('WebRTC 屏幕共享')}
                </Text>
              </Space>
              <Tag color={connected ? 'success' : 'default'}>
                {connected ? t('已连接') : t('未连接')}
              </Tag>
            </div>

            <div className="hide-scrollbar min-h-0 flex-1 overflow-y-auto">
              <ShareSettingsCard
                split
                settings={settings}
                isSharing={isSharing}
                switchingResolution={switchingResolution}
                switchingSource={switchingSource}
                cameras={cameras}
                onPresetChange={(id) => void handlePresetChange(id)}
                onResolutionChange={(value) => {
                  void handleResolutionChange(value)
                }}
                onFrameRateChange={handleFrameRateSettingChange}
                onDegradationChange={handleDegradationChange}
                onAudioBitrateChange={handleAudioBitrateChange}
                onSystemAudioChange={handleSystemAudioChange}
                onMicrophoneChange={handleMicrophoneChange}
                onCaptureSourceChange={handleCaptureSourceChange}
                onCameraDeviceChange={handleCameraDeviceChange}
              />
            </div>

            <Button
              variant="primary"
              className="mt-4 w-full shrink-0"
              icon={<Monitor className="h-5 w-5" />}
              onClick={handleStart}
              loading={starting}
              disabled={starting || closing}
            >
              {starting ? t('正在请求权限...') : t('开始共享')}
            </Button>
            <Paragraph
              type="secondary"
              className="mt-2 m-0 shrink-0 text-center text-[10px] leading-tight"
            >
              {t('将链接发送给观看方，对方打开后即可自动加入房间观看。')}
            </Paragraph>
          </div>
        </div>
      )}

      {inDesktopShell && (
        <CaptureSettingsDialog
          open={captureDialogOpen}
          prefs={capturePrefs}
          onCancel={() => setCaptureDialogOpen(false)}
          onSave={handleCapturePrefsSave}
        />
      )}

      <ConfirmModal
        open={confirmClose}
        onClose={() => setConfirmClose(false)}
        onOk={() => {
          setConfirmClose(false)
          handleStopSharing()
        }}
        onCancel={() => setConfirmClose(false)}
        title={t('结束共享')}
        okText={t('确认结束')}
        cancelText={t('取消')}
      >
        {t(
          '结束共享将停止屏幕共享并断开观众连接，房间仍会保留，您可以重新开始共享或切换到一起看模式。'
        )}
      </ConfirmModal>
    </div>
  )
}

export default WebrtcSharePage
