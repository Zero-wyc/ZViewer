/**
 * 共享画面播放器外壳：舞台、控制栏、加载 / 缓冲 / 错误遮罩与全屏宿主
 * FlvPlayer 与 WebRTC 观众端共用；调用方提供媒体内容、状态与回调
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Maximize,
  Maximize2,
  MessageSquare,
  Minimize,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { Spinner } from '@/components/ui/Spinner'
import { Tag } from '@/components/ui/Tag'
import { IconButton, RotateButton } from '@/components/VideoControls'
import { cn } from '@/lib/utils'
import {
  isIOSDevice,
  supportsContainerFullscreen,
  isElementFullscreen,
  exitFullscreen,
  requestFullscreen,
  onFullscreenChange,
} from '@/lib/fullscreen-utils'
import { usePlayerRotation } from '@/lib/player-orientation'
import {
  useControlBarAutoHide,
  type ControlBarInteraction,
  type ControlBarInteractionKind,
} from '@/hooks/useControlBarAutoHide'
import { useIsPortraitMobile } from '@/hooks/useMediaQuery'
import { useFullscreenOverlayHost } from '@/hooks/useFullscreenOverlayHost'
import { CommentSplit } from '@/components/CommentSplit'
import {
  useCommentSplit,
  useCommentSplitOrientation,
} from '@/hooks/useCommentSplit'
import { t } from '@/i18n'

/** 直播连接状态 */
export type PlayerChromeStatus =
  | 'connecting'
  | 'playing'
  | 'error'
  | 'stopped'
  /** 房主暂停共享，观众冻结在最后一帧 */
  | 'paused'

interface PlayerChromeProps {
  /** 媒体内容（video 容器 / RemoteVideoPlayer） */
  children: ReactNode
  /** 媒体之上、控制栏之下的内容（如静音提示按钮） */
  overlay?: ReactNode
  /** 作用于舞台元素 */
  className?: string
  status: PlayerChromeStatus
  /** 来源标签，如「OBS 推流」「WebRTC 共享」 */
  sourceLabel: string
  isPlaying: boolean
  isMuted: boolean
  onTogglePlayPause: () => void
  onToggleMute: () => void
  onRefresh: () => void
  loading?: boolean
  loadingTip?: string
  /** 起播缓冲遮罩 */
  warming?: boolean
  warmingTip?: string
  errorMsg?: string | null
  errorHint?: string
  /** 网页全屏（受控） */
  webFullscreen: boolean
  onToggleWebFullscreen: () => void
  /** 全屏时可分屏显示的评论区 */
  commentPanel?: ReactNode
  /** 手机竖屏非全屏时「查看全部评论」入口 */
  onOpenCommentSheet?: () => void
  /** 由调用方判断竖屏 / 非全屏 */
  canOpenCommentSheet?: boolean
  /** 额外控制栏按钮（如画中画 / 批注 / 音量滑杆） */
  extraControls?: ReactNode
  /** 额外状态标签，渲染在第二行 */
  extraStatus?: ReactNode
  /** 控制栏上方的浮动面板，跟随控制栏一起显隐 */
  barPopover?: ReactNode
  /** 默认贴右端；横屏矮窗的横排批注条居中，避免被右下角悬浮球压住 */
  barPopoverAlign?: 'right' | 'center'
  /** 全屏浮层宿主 owner，语音 / 音乐悬浮球 portal 的归属 */
  overlayOwner: string
}

/**
 * 分屏打开时的交互判定：控制栏与批注画布 normal，分屏面板 / 分隔条 quiet，
 * 舞台按下时可见则 swallow、隐藏则 normal，其余画面按下 toggle；
 * hover 永不 swallow
 */
function resolveInteraction(
  target: EventTarget | null,
  kind: ControlBarInteractionKind,
  splitActive: boolean,
  controlBarVisible: boolean
): ControlBarInteraction {
  const el = target instanceof Element ? target : null
  if (el?.closest('.vc-container')) return 'normal'
  // 批注画布不算「点播放器」，避免画笔时收掉控制栏
  if (el?.closest('[data-annotation-canvas]')) return 'normal'
  if (
    el?.closest(
      '[data-comment-split-pane], [data-split-ignore-click], [data-comment-split] [role="separator"]'
    )
  ) {
    return 'quiet'
  }
  if (splitActive && kind === 'down') {
    if (!controlBarVisible) return 'normal'
    return 'swallow'
  }
  if (kind === 'down' && el?.closest('video, canvas')) return 'toggle'
  return 'normal'
}

export function PlayerChrome({
  children,
  overlay,
  className,
  status,
  sourceLabel,
  isPlaying,
  isMuted,
  onTogglePlayPause,
  onToggleMute,
  onRefresh,
  loading = false,
  loadingTip,
  warming = false,
  warmingTip,
  errorMsg = null,
  errorHint,
  webFullscreen,
  onToggleWebFullscreen,
  commentPanel,
  onOpenCommentSheet,
  canOpenCommentSheet = false,
  extraControls,
  extraStatus,
  barPopover,
  barPopoverAlign = 'right',
  overlayOwner,
}: PlayerChromeProps) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  // 全屏浮层按实测高度抬到控制栏上方，窄屏按钮换行时高度会变
  const controlBarRef = useRef<HTMLDivElement | null>(null)
  const controlBarVisibleRef = useRef(false)
  // 本次按下时控制栏是否隐藏：隐藏时第一次点画面只唤醒控制栏，不关分屏
  const barHiddenAtTapRef = useRef(false)
  const [isFullscreen, setIsFullscreen] = useState(false)

  // 原生全屏状态，决定按钮图标与分屏可用性
  useEffect(
    () =>
      onFullscreenChange(() =>
        setIsFullscreen(Boolean(document.fullscreenElement))
      ),
    []
  )

  // 触屏全屏后旋转
  const rotation = usePlayerRotation({
    stageRef,
    active: isFullscreen || webFullscreen,
    cssFallbackActive: webFullscreen,
  })

  const commentSplit = useCommentSplit(isFullscreen || webFullscreen)
  const commentSplitOrientation = useCommentSplitOrientation()
  const splitActive = commentSplit.active && Boolean(commentPanel)
  const portraitMobile = useIsPortraitMobile()
  // 手机竖屏非全屏评论区域小，控制栏给入口弹大列表
  const showCommentSheetButton =
    Boolean(commentPanel) &&
    Boolean(onOpenCommentSheet) &&
    canOpenCommentSheet &&
    portraitMobile &&
    !isFullscreen &&
    !webFullscreen

  const handleBlockedStageInteraction = useCallback(() => {
    if (splitActive) commentSplit.close()
  }, [splitActive, commentSplit])

  const handleVideoClickClose = useCallback(() => {
    if (barHiddenAtTapRef.current) return
    commentSplit.close()
  }, [commentSplit])

  // 固定判定函数引用：否则高频更新会重启 effect 并重置自动收起计时器，控制栏永远收不起来
  const resolveInteractionCb = useCallback(
    (target: EventTarget | null, kind: ControlBarInteractionKind) =>
      resolveInteraction(
        target,
        kind,
        splitActive,
        controlBarVisibleRef.current
      ),
    [splitActive]
  )

  const controlBarVisible = useControlBarAutoHide(stageRef, {
    disabled: loading || Boolean(errorMsg),
    resolveInteraction: resolveInteractionCb,
    onBlockedInteraction: handleBlockedStageInteraction,
  })
  // 布局阶段同步 ref，保证事件回调读到最新值，且不在渲染期读写 ref
  useLayoutEffect(() => {
    controlBarVisibleRef.current = controlBarVisible
  }, [controlBarVisible])

  // 捕获阶段记录按下瞬间的可见性（同一次事件里 state 还没刷新）
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return undefined
    const handleTapStart = () => {
      barHiddenAtTapRef.current = !controlBarVisibleRef.current
    }
    stage.addEventListener('pointerdown', handleTapStart, true)
    return () => stage.removeEventListener('pointerdown', handleTapStart, true)
  }, [])

  useFullscreenOverlayHost({
    owner: overlayOwner,
    stageRef,
    active: isFullscreen || webFullscreen,
    controlBarVisible,
    barRef: controlBarRef,
  })

  const handleFullscreen = useCallback(() => {
    // iOS / 不支持容器全屏时退回网页全屏（CSS 模拟，保留控制栏）
    if (isIOSDevice() || !supportsContainerFullscreen()) {
      onToggleWebFullscreen()
      return
    }
    const stage = stageRef.current
    if (!stage) return
    if (isElementFullscreen(stage)) {
      void exitFullscreen()
    } else {
      void requestFullscreen(stage).catch(() => {
        onToggleWebFullscreen()
      })
    }
  }, [onToggleWebFullscreen])

  const statusColor =
    status === 'playing' ? 'success' : status === 'error' ? 'danger' : 'primary'
  const statusLabel =
    status === 'playing'
      ? t('直播中')
      : status === 'error'
        ? t('连接失败')
        : status === 'stopped'
          ? t('已停止')
          : status === 'paused'
            ? t('已暂停')
            : t('连接中')

  return (
    <div
      ref={stageRef}
      className={cn(
        'zart-stage group',
        webFullscreen && 'zart-web-fullscreen fixed inset-0 z-[100]',
        className
      )}
      style={webFullscreen ? { width: '100dvw', height: '100dvh' } : undefined}
    >
      <CommentSplit
        active={splitActive}
        orientation={commentSplitOrientation}
        ratio={commentSplit.ratio}
        onRatioChange={commentSplit.setRatio}
        comment={commentPanel}
        commentLabel={t('评论区')}
        onVideoClickClose={handleVideoClickClose}
      >
        <div className="relative h-full w-full overflow-hidden">
          {children}
          {overlay}
        </div>

        {loading && !errorMsg && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/80">
            <Spinner tip={loadingTip ?? t('正在连接直播流...')} size={32} />
          </div>
        )}
        {/* 缓冲攒够后再开播，避免起播卡顿 */}
        {!loading && !errorMsg && warming && (
          <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 bg-black/85">
            <Spinner size={32} />
            <span className="text-sm text-white/80">
              {warmingTip ?? t('正在缓冲视频')}
            </span>
          </div>
        )}
        {errorMsg && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/90 p-6 text-center">
            <div className="text-base font-medium text-[var(--md-sys-color-error)]">
              {errorMsg}
            </div>
            <div className="text-sm text-[var(--md-sys-color-on-surface-variant)]">
              {errorHint ?? t('请检查网络连接或房主推流状态')}
            </div>
            <button
              type="button"
              className="mt-1 rounded-lg border border-white/20 px-4 py-1.5 text-sm text-white transition-colors hover:bg-white/10"
              onClick={onRefresh}
            >
              {t('重新连接')}
            </button>
          </div>
        )}

        {!loading && !errorMsg && !warming && (
          <div
            ref={controlBarRef}
            data-player-control-bar=""
            className={cn(
              'vc-container absolute bottom-0 left-0 right-0 z-20 p-2',
              !controlBarVisible && 'pointer-events-none'
            )}
          >
            {barPopover && (
              <div
                className={cn(
                  'absolute inset-x-0 bottom-full z-30 mb-2 flex transition-all duration-200 ease-out',
                  barPopoverAlign === 'center'
                    ? 'justify-center'
                    : 'justify-end pr-2',
                  controlBarVisible
                    ? 'translate-y-0 opacity-100'
                    : 'pointer-events-none translate-y-2 opacity-0'
                )}
              >
                <div className="pointer-events-auto">{barPopover}</div>
              </div>
            )}
            <div
              className={cn(
                'glass-strong rounded-xl px-2.5 py-2 shadow-lg',
                controlBarVisible
                  ? 'zart-controlbar-enter'
                  : 'zart-controlbar-exit'
              )}
            >
              <div className="flex flex-wrap items-center vc-gap">
                <IconButton
                  icon={isPlaying ? <Pause /> : <Play />}
                  label={isPlaying ? t('暂停') : t('播放')}
                  onClick={onTogglePlayPause}
                />
                <IconButton
                  icon={isMuted ? <VolumeX /> : <Volume2 />}
                  label={isMuted ? t('取消静音') : t('静音')}
                  onClick={onToggleMute}
                />
                <IconButton
                  icon={webFullscreen ? <Minimize /> : <Maximize />}
                  label={webFullscreen ? t('退出网页全屏') : t('网页全屏')}
                  onClick={onToggleWebFullscreen}
                />
                {commentPanel && (isFullscreen || webFullscreen) && (
                  <IconButton
                    icon={<MessageSquare />}
                    label={t('评论区')}
                    active={commentSplit.open}
                    onClick={commentSplit.toggle}
                  />
                )}
                {showCommentSheetButton && (
                  <IconButton
                    icon={<MessageSquare />}
                    label={t('查看评论')}
                    onClick={onOpenCommentSheet}
                  />
                )}
                {extraControls}
                {rotation.canRotate && (
                  <RotateButton
                    forcedLandscape={rotation.forcedLandscape}
                    onToggle={rotation.toggle}
                  />
                )}
                <IconButton
                  icon={isFullscreen ? <Minimize2 /> : <Maximize2 />}
                  label={isFullscreen ? t('退出全屏') : t('全屏')}
                  onClick={handleFullscreen}
                />
                <IconButton
                  icon={<RefreshCw />}
                  label={t('刷新连接')}
                  onClick={onRefresh}
                />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Tag color={statusColor}>{statusLabel}</Tag>
                <Tag color="primary">{sourceLabel}</Tag>
                {isMuted ? (
                  <Tag color="default">{t('静音中')}</Tag>
                ) : (
                  <Tag color="cyan">{t('音频开启')}</Tag>
                )}
                {extraStatus}
              </div>
            </div>
          </div>
        )}
      </CommentSplit>
    </div>
  )
}
