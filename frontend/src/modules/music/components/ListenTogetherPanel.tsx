import { getApiUrl } from '@/lib/api'
import { musicCoverUrl } from '../utils/neteaseImage'
/** 一起听完整播放器：播放卡与歌词面板并排；引擎由 MusicPlayerProvider 持有，观众控制走申请制 */
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  getPositionSec,
  subscribePositionSec,
} from '../hooks/usePlaybackPosition'
import { Music } from 'lucide-react'
import type { Socket } from 'socket.io-client'
import { useIsPortraitMobile, useIsLandscapeShort } from '@/hooks/useMediaQuery'
import { useMusicVideoBackground } from '../hooks/useMusicVideoBackground'
import { useQueueAdd, songToUpsertItem } from '../hooks/useQueueAdd'
import { useMusicStore } from '../store'
import {
  useMusicSettingsStore,
  normalizeBgVideoFit,
  normalizeBiliCoverShape,
} from '../store-settings'
import { useMusicPlayer, MusicPlayerContext } from '../hooks/useMusicPlayer'
import { MusicPlayerProvider } from '../MusicPlayerContext'
import { DanmakuLayer } from '@/modules/danmaku/components/DanmakuLayer'
import { BiliFavCollectModal } from './BiliFavCollectModal'
import type { LyricLine } from '../utils/lrc'
import {
  applyLyricLineOffsets,
  buildNextLyricLineOffsetStore,
  getLyricOffsetSongKey,
  loadLyricLineOffsetStore,
  saveLyricLineOffsetStore,
  type LyricLineOffsetStore,
} from '../utils/lyricLineOffset'
import { cn } from '@/lib/utils'
import { MusicVideoModal } from './MusicVideoModal'
import {
  COMMENT_TOTAL_EVENT,
  getCommentCountBadge,
  getCommentTargetKey,
} from './comments/comment-total-cache'
import { prefetchSongCommentTotal } from './SongCommentsPanel'
import { prefetchBiliCommentTotal } from './BiliCommentsPanel'
import { NcmSearchModal } from './NcmSearchModal'
import { CARD_TONE_VARS } from '../utils/playerTone'
import { LYRIC_ADVANCE_SEC, PLAY_MODE_ORDER } from '../constants'
import { PlayerSettingsModal } from './PlayerSettingsModal'
import { useBilibiliDanmaku } from '../hooks/useBilibiliDanmaku'
import { useBackgroundVideoSync } from '../hooks/useBackgroundVideoSync'
import { useLyricTrack } from '../hooks/useLyricTrack'
import { useSongFavorite } from '../hooks/useSongFavorite'
import { useSongQuality } from '../hooks/useSongQuality'
import { useNoticeToast } from '../hooks/useNoticeToast'
import { PlayerBackgroundLayer } from './PlayerBackgroundLayer'
import { PlayerNoticeOverlay } from './PlayerNoticeOverlay'
import { PlayerSongControl } from './PlayerSongControl'
import { PlayerMobileToolbarRow } from './PlayerMobileToolbarRow'
import { PlayerCardFace } from './PlayerCardFace'
import { PlayerLyricPanelShell } from './PlayerLyricPanelShell'
import { useImmersiveMode } from '../hooks/useImmersiveMode'
import { useSeekLock } from '../hooks/useSeekLock'
import { usePlayerUiTone } from '../hooks/usePlayerUiTone'
import { useLandscapeToolbarFlash } from '../hooks/useLandscapeToolbarFlash'
import { useToolbarScrollable } from '../hooks/useToolbarScrollable'
import { useVolumeSliderDrag } from '../hooks/useVolumeSliderDrag'
import { useFullscreenToggle } from '../hooks/useFullscreenToggle'
import { t as translate } from '@/i18n'

export interface ListenTogetherPanelProps {
  socket: Socket | null
  roomId: string
  isHost: boolean
  username?: string
  isWebFullscreen?: boolean
  canManage?: boolean
}

export function ListenTogetherPanel({
  socket,
  roomId,
  isHost,
  username,
  isWebFullscreen,
  canManage,
}: ListenTogetherPanelProps) {
  // 复用外层 Provider，避免双引擎导致切歌不同步
  const outerPlayer = useContext(MusicPlayerContext)
  if (outerPlayer) {
    return (
      <ListenTogetherInner
        socket={socket}
        roomId={roomId}
        isHost={isHost}
        isWebFullscreen={isWebFullscreen}
        canManage={canManage}
      />
    )
  }
  return (
    <MusicPlayerProvider
      socket={socket}
      roomId={roomId}
      isHost={isHost}
      username={username}
    >
      <ListenTogetherInner
        socket={socket}
        roomId={roomId}
        isHost={isHost}
        isWebFullscreen={isWebFullscreen}
        canManage={canManage}
      />
    </MusicPlayerProvider>
  )
}

function ListenTogetherInner({
  socket,
  roomId,
  isHost,
  isWebFullscreen,
  canManage,
}: {
  socket: Socket | null
  roomId: string
  isHost: boolean
  isWebFullscreen?: boolean
  canManage?: boolean
}) {
  const {
    togglePlay,
    next,
    prev,
    seek,
    setPlayMode,
    requestControl,
    approveControl,
    rejectControl,
    currentSong,
    canControl,
    hostOffline,
    syncNotice,
    syncNoticeKind,
    setSyncNotice,
    isPlaying,
    playMode,
    volume,
    setVolume,
    getAudio,
  } = useMusicPlayer()

  const closePlayerOverlay = useMusicStore((s) => s.closePlayerOverlay)
  const queuePopupOpen = useMusicStore((s) => s.queuePopupOpen)
  const setQueuePopupOpen = useMusicStore((s) => s.setQueuePopupOpen)
  const loginStatus = useMusicStore((s) => s.loginStatus)

  const isPortraitMobile = useIsPortraitMobile()
  const isLandscapeShort = useIsLandscapeShort()

  // 触屏无 hover，横屏工具栏触摸后显形 3s
  const { landscapeToolbarVisible, flashLandscapeToolbar } =
    useLandscapeToolbarFlash(isLandscapeShort)
  // 竖屏歌词独占视图与桌面歌词面板是两个独立开关
  const [mobileLyricView, setMobileLyricView] = useState(false)
  const [desktopLyricView, setDesktopLyricView] = useState(true)
  const [showSettings, setShowSettings] = useState(false)
  const [ncmSearchOpen, setNcmSearchOpen] = useState(false)

  const queue = useMusicStore((s) => s.queue)
  const currentKey = useMusicStore((s) => s.currentKey)

  const songId = currentSong?.songId
  const cover = musicCoverUrl(currentSong?.cover, 600, getApiUrl())

  const musicVideoCli = useMusicSettingsStore((s) => s.musicVideoCli)
  /** qn=0 为自动，变更即重解析 */
  const musicVideoQn = useMusicSettingsStore((s) => s.musicVideoQn)
  const musicVideoServerDash = useMusicSettingsStore(
    (s) => s.musicVideoServerDash
  )
  const bgVideoFit = normalizeBgVideoFit(
    useMusicSettingsStore((s) => s.bgVideoFit)
  )
  const biliCoverShape = normalizeBiliCoverShape(
    useMusicSettingsStore((s) => s.biliCoverShape)
  )
  const isBiliSong = currentKey?.startsWith('bili:') ?? false
  // 仅 B站 条目带 bvid 时生成；?t 单位为秒，点击时读进度避免高频重渲染
  const biliBvid = isBiliSong ? (currentSong?.biliBvid ?? null) : null
  const buildBiliSourceUrl = useCallback(() => {
    if (!isBiliSong || !biliBvid) return null
    const t = getPositionSec()
    return `https://www.bilibili.com/video/${biliBvid}${
      t >= 1 ? `?t=${Math.floor(t)}` : ''
    }`
  }, [isBiliSong, biliBvid])
  // 评论面板 key 为 bili:<bvid>
  const currentBiliBvid = isBiliSong ? (currentSong?.biliBvid ?? null) : null
  const canComment = (songId != null && songId > 0) || currentBiliBvid != null

  const biliDanmakuEnabled = useMusicSettingsStore((s) => s.biliDanmakuEnabled)
  const setMusicSettings = useMusicSettingsStore((s) => s.set)
  // hook 返回 ref，必须解构后再在 render 期读取
  const {
    layerRef: biliDanmakuLayerRef,
    active: biliDanmakuActive,
    aboveUi: biliDanmakuAboveUi,
    style: biliDanmakuStyle,
  } = useBilibiliDanmaku({
    isBiliSong,
    biliCid: currentSong?.biliCid ?? 0,
    enabled: biliDanmakuEnabled,
  })

  const musicVideoBg = useMusicVideoBackground(
    isBiliSong ? null : (songId ?? null),
    musicVideoCli,
    isBiliSong ? (currentSong?.biliBvid ?? null) : null,
    currentSong?.biliCid ?? 0,
    musicVideoQn,
    musicVideoServerDash
  )
  // 必须解构回包，render 期整体对象成员访问会触发 refs 规则报错
  const {
    videoRef: bgVideoRef,
    visible: bgVideoVisible,
    hasSource: bgVideoReady,
    videoHandlers: bgVideoHandlers,
  } = useBackgroundVideoSync({
    source: musicVideoBg.source,
    status: musicVideoBg.status,
    isPlaying,
  })
  const {
    immersive,
    enter: enterImmersive,
    onTap: handleImmersiveTap,
  } = useImmersiveMode({ available: bgVideoReady, togglePlay })

  // B站 视频不响应双击入队
  const { add: queueAdd } = useQueueAdd(socket, roomId, canManage ?? isHost)
  const handleSongNameDoubleClick = useCallback(() => {
    if (!currentSong || isBiliSong) return
    queueAdd(songToUpsertItem(currentSong), { notify: true })
  }, [currentSong, isBiliSong, queueAdd])

  const [rightPanelMode, setRightPanelMode] = useState<0 | 1>(0)
  /** 评论数徽章，万位缩写 */
  const [commentBadge, setCommentBadge] = useState('0')
  useEffect(() => {
    // 徽章 key：B站 为 bili:<bvid>，网易云为 song:<songId>
    const key = currentBiliBvid
      ? `bili:${currentBiliBvid}`
      : getCommentTargetKey(songId ?? -1)
    const refresh = () => setCommentBadge(getCommentCountBadge(key))
    refresh()
    window.addEventListener(COMMENT_TOTAL_EVENT, refresh)
    // 加载即预取评论总数，缓存命中则跳过
    if (currentBiliBvid) {
      void prefetchBiliCommentTotal(currentBiliBvid)
    } else if (songId != null && songId > 0) {
      void prefetchSongCommentTotal(songId)
    }
    return () => window.removeEventListener(COMMENT_TOTAL_EVENT, refresh)
  }, [currentBiliBvid, songId])

  // 行偏移按歌与行键存入 localStorage，跨会话生效
  const [lineOffsetStore, setLineOffsetStore] = useState<LyricLineOffsetStore>(
    () => loadLyricLineOffsetStore()
  )
  const { lyricLines, emptyMode, lyricRevealed, songSwitching } = useLyricTrack(
    {
      songId,
      currentKey,
      biliBvid: currentSong?.biliBvid,
      biliCid: currentSong?.biliCid,
      biliDurationMs: currentSong?.durationMs,
    }
  )

  const {
    canLike,
    liked,
    toggleLike: handleLike,
    biliLikeFavTitle,
    biliFavModalOpen,
    setBiliFavModalOpen,
    biliCollected,
    biliCollectedMark,
    setBiliCollectedMark,
    biliCollecting,
    toggleBiliCollect: handleBiliCollect,
  } = useSongFavorite({
    songId,
    biliBvid,
    ncmLoggedIn: loginStatus.loggedIn,
  })

  /** 显示行：原时间减行偏移并强制单调 */
  const displayLyricLines = useMemo(
    () =>
      applyLyricLineOffsets(
        lyricLines,
        lineOffsetStore,
        getLyricOffsetSongKey(songId)
      ),
    [lyricLines, lineOffsetStore, songId]
  )

  /** delta>0 提前，delta<0 延后，0 重置 */
  const handleUpdateLineOffset = useCallback(
    (line: LyricLine, deltaSec: number) => {
      const songKey = getLyricOffsetSongKey(songId)
      const lineKey = line.lyricLineKey
      if (!songKey || !lineKey) return
      const current = line.lyricLineOffsetSec ?? 0
      const nextOffset = deltaSec !== 0 ? current + deltaSec : -current
      setLineOffsetStore((prev) => {
        const next = buildNextLyricLineOffsetStore(
          prev,
          songKey,
          lineKey,
          nextOffset
        )
        saveLyricLineOffsetStore(next)
        return next
      })
    },
    [songId]
  )

  /** 高亮行快照为行索引，仅跨行时才重渲染 */
  const activeLyricIndex = useSyncExternalStore(
    subscribePositionSec,
    () => {
      const pos = getPositionSec()
      if (displayLyricLines.length === 0) return -1
      let ans = -1
      let lo = 0
      let hi = displayLyricLines.length - 1
      const target = pos + LYRIC_ADVANCE_SEC
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (displayLyricLines[mid].time <= target) {
          ans = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return ans
    },
    () => -1
  )

  /** 引用稳定，避免自动消失 effect 重建 timer */
  const dismissNotice = useCallback(() => setSyncNotice(null), [setSyncNotice])
  const { noticeView, noticeLeaving } = useNoticeToast({
    notice: syncNotice,
    noticeKind: syncNoticeKind,
    dismiss: dismissNotice,
  })

  // 进度按 0.25s 量化订阅，高频更新只重渲染进度条
  const durationSec = currentSong ? currentSong.durationMs / 1000 : 0

  const { seekLock, seekWithLock, lockOnly } = useSeekLock({ seek, currentKey })

  // 观众点击走申请，房主或房主离线时直接控制
  const handlePlayPause = useCallback(() => {
    if (canControl) {
      togglePlay()
    } else {
      requestControl(isPlaying ? 'pause' : 'play')
    }
  }, [canControl, togglePlay, requestControl, isPlaying])

  const handleNext = useCallback(() => {
    if (canControl) next()
    else requestControl('next')
  }, [canControl, next, requestControl])

  const handlePrev = useCallback(() => {
    if (canControl) prev()
    else requestControl('prev')
  }, [canControl, prev, requestControl])

  /** 观众 seek：本地只挂 2s 等位锁，实际跳转由房主执行 */
  const handleViewerSeek = useCallback(
    (time: number) => {
      lockOnly(time)
      requestControl('seek', time)
    },
    [lockOnly, requestControl]
  )

  const handleLyricSeek = useCallback(
    (time: number) => {
      if (canControl) seekWithLock(time)
      else handleViewerSeek(time)
    },
    [canControl, seekWithLock, handleViewerSeek]
  )

  const handleTogglePlayMode = useCallback(() => {
    const idx = PLAY_MODE_ORDER.indexOf(playMode)
    const nextMode =
      PLAY_MODE_ORDER[(idx + 1) % PLAY_MODE_ORDER.length] ?? 'order'
    setPlayMode(nextMode)
  }, [playMode, setPlayMode])

  // 音量仅本地生效；拖动期间锁滚动与文本选择
  const { volumeTrackRef, volumeDragging, handleVolumePointerDown } =
    useVolumeSliderDrag(setVolume)


  const coverBlur = useMusicSettingsStore((s) => s.coverBlur)
  const coverBlurLevel = useMusicSettingsStore((s) => s.coverBlurLevel)
  const videoBlurLevel = useMusicSettingsStore((s) => s.videoBlurLevel)
  /** 毛玻璃关闭时为 0，显示未模糊封面 */
  const coverBlurPx = coverBlur ? coverBlurLevel : 0
  const bgDim = useMusicSettingsStore((s) => s.bgDim)
  const {
    uiTone,
    toggleUiTone: togglePlayerUiTone,
    toolbarTone,
  } = usePlayerUiTone()
  const { toolbarRef, scrollable: toolbarScrollable } = useToolbarScrollable()
  const { isFullscreen, toggle: toggleFullscreen } = useFullscreenToggle()
  const uiOpacity = useMusicSettingsStore((s) => s.uiOpacity)
  /** UI 模糊半径 px，范围 0-40，非法值回退 12px */
  const uiBlurLevel = useMusicSettingsStore((s) => s.uiBlurLevel)
  const uiBlurPx =
    Number.isFinite(uiBlurLevel) && uiBlurLevel >= 0
      ? Math.min(40, uiBlurLevel)
      : 12
  const lyricBlur = useMusicSettingsStore((s) => s.lyricBlur)
  const lyricBlurLevel = useMusicSettingsStore((s) => s.lyricBlurLevel)
  const lyricMaskOpacity = useMusicSettingsStore((s) => s.lyricMaskOpacity)
  const lyricMaskBlur = useMusicSettingsStore((s) => s.lyricMaskBlur)
  const audioVisualizer = useMusicSettingsStore((s) => s.audioVisualizer)
  const lyricSize = useMusicSettingsStore((s) => s.lyricSize)
  const tlyricSize = useMusicSettingsStore((s) => s.tlyricSize)
  const rlyricSize = useMusicSettingsStore((s) => s.rlyricSize)
  const lyricInterlude = useMusicSettingsStore((s) => s.lyricInterlude)
  const defaultShowTrans = useMusicSettingsStore((s) => s.showSongTranslation)

  // 翻译初值取设置且不写回；原词恒显示
  const [lyricOriginal] = useState(true)
  const [lyricTrans, setLyricTrans] = useState(defaultShowTrans)
  const [lyricRoma, setLyricRoma] = useState(false)
  const [showMusicVideo, setShowMusicVideo] = useState(false)
  const showTranslation = lyricTrans

  const hasTransLyric = lyricLines.some(
    (l) => l.translation != null && l.translation.trim() !== ''
  )
  const hasRomaLyric = lyricLines.some(
    (l) => l.roman != null && l.roman.trim() !== ''
  )

  const qualityLabel = useSongQuality(songId)

  // 插播曲目不入队列，播放期间 queue 为空也需渲染主内容
  const queueEmpty = queue.length === 0 && currentSong == null
  /** UI 透明度 %（30-100），只作用于 UI 图层，不参与冰霜层模糊 */
  const uiFade =
    Number.isFinite(uiOpacity) && uiOpacity > 0
      ? Math.min(1, Math.max(0.3, uiOpacity / 100))
      : 1
  const songName = currentSong?.name ?? translate('一起听')
  const artist = currentSong?.artist ?? ''

  // 无歌词或纯音乐时不渲染面板，评论模式不受影响；切到有歌词曲目自动恢复
  const lyricPanelVisible =
    rightPanelMode === 1 || (lyricRevealed && emptyMode === null)

  // 竖屏歌词独占需同时有歌词，否则回退播放卡避免整页空白
  const mobileLyricViewActive = mobileLyricView && lyricPanelVisible

  return (
    <div
      className="relative flex h-full min-w-0 flex-col overflow-hidden"
      // 文字色用玻璃作用域变量，避免亮壁纸上全局切深字导致面板不可读
      style={
        {
          '--lt-ui-alpha': uiFade,
          '--lt-ui-blur': `${uiBlurPx}px`,
          '--md-sys-color-on-surface': 'var(--lt-glass-on-surface)',
          '--md-sys-color-on-surface-variant':
            'var(--lt-glass-on-surface-variant)',
          '--md-sys-color-outline': 'var(--lt-glass-outline)',
          '--md-sys-color-outline-variant': 'var(--lt-glass-outline-variant)',
        } as React.CSSProperties
      }
    >
      <PlayerBackgroundLayer
        cover={cover}
        songId={songId}
        coverBlurPx={coverBlurPx}
        videoUrl={musicVideoBg.source?.url ?? null}
        videoFit={bgVideoFit}
        videoBlurLevel={videoBlurLevel}
        videoRef={bgVideoRef}
        videoHandlers={bgVideoHandlers}
        videoVisible={bgVideoVisible}
        bgDim={bgDim}
        immersive={immersive}
        onImmersiveTap={handleImmersiveTap}
      />

      {/* 弹幕层不挡交互，层级随设置切换；纯净模式抬到视频与压暗层之上 */}
      {biliDanmakuActive && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            zIndex: immersive ? 73 : biliDanmakuAboveUi ? 10 : 1,
          }}
        >
          <DanmakuLayer
            ref={biliDanmakuLayerRef}
            opacity={biliDanmakuStyle.opacity}
            displayArea={biliDanmakuStyle.displayArea}
            density={biliDanmakuStyle.advanced.density}
            speed={biliDanmakuStyle.speed}
            scaleWithScreen={biliDanmakuStyle.scaleWithScreen}
            filters={biliDanmakuStyle.filters}
            advancedStyle={biliDanmakuStyle.advanced}
            fontSize={biliDanmakuStyle.fontSize}
          />
        </div>
      )}

      <PlayerNoticeOverlay
        hostOffline={hostOffline}
        canControl={canControl}
        syncNotice={syncNotice}
        noticeLeaving={noticeLeaving}
        noticeView={noticeView}
        isHost={isHost}
        approveControl={approveControl}
        rejectControl={rejectControl}
        immersive={immersive}
      />

      

      {queueEmpty ? (
        
        <div
          className={cn(
            'relative z-[1] flex flex-1 flex-col items-center justify-center gap-3',
            immersive && 'invisible'
          )}
          style={uiFade < 1 ? { opacity: uiFade } : undefined}
        >
          <div
            className="flex h-16 w-16 items-center justify-center rounded-full"
            style={{ backgroundColor: 'var(--glass-bg)' }}
          >
            <Music
              className="h-8 w-8 opacity-40"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            />
          </div>
          <span className="text-sm font-medium text-[var(--md-sys-color-on-surface)]">
            {translate('还没有歌曲')}
          </span>
          <span className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
            {translate('在主框架搜索添加')}
          </span>
        </div>
      ) : (
        
        <div
          onPointerDown={isLandscapeShort ? flashLandscapeToolbar : undefined}
          className={cn(
            'relative z-[1] flex h-full min-h-0 items-stretch justify-start',
            'pb-[60px] pt-[95px]',
            isWebFullscreen ? 'px-[60px]' : 'px-[45px]',
            isPortraitMobile &&
              'flex-col justify-start gap-2.5 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-16',
            
            isLandscapeShort && 'px-4 pb-5 pt-9',
            immersive && 'invisible'
          )}
          style={
            {
              '--lt-card-w': 'clamp(280px, 42vh, 480px)',
            } as React.CSSProperties
          }
        >
          
          <div
            key={
              isPortraitMobile
                ? mobileLyricViewActive
                  ? 'm-hidden'
                  : 'm-card'
                : 'd-card'
            }
            className={cn(
              'player-card-in group relative z-[1] shrink-0',
              isPortraitMobile
                ? cn(
                    'w-full max-w-[420px] self-center',
                    mobileLyricViewActive ? 'hidden' : 'flex-1'
                  )
                : cn(
                    // mr-[50px] 为工具栏专列，显隐都保留，避免遮挡歌词
                    'mr-[50px] w-[var(--lt-card-w)] max-w-[calc(100%-50px-2rem)]'
                  )
            )}
            style={
              {
                padding: '16px 12px',
                paddingBottom: '4vh',
                // 卡底毛玻璃采样亮度不定，文字色随 tint 同组切换避免灰字
                ...CARD_TONE_VARS[uiTone],
              } as React.CSSProperties
            }
          >
            
            <span
              className="pointer-events-none absolute -left-[max(0.75vh,4px)] -top-[max(0.75vh,4px)] z-[100] h-[max(1.5vh,8px)] w-[max(1.5vh,8px)]"
              style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
              aria-hidden="true"
            />
            <span
              className="pointer-events-none absolute -right-[max(0.75vh,4px)] -top-[max(0.75vh,4px)] z-[100] h-[max(1.5vh,8px)] w-[max(1.5vh,8px)]"
              style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
              aria-hidden="true"
            />
            <span
              className="pointer-events-none absolute -bottom-[max(0.75vh,4px)] -right-[max(0.75vh,4px)] z-[100] h-[max(1.5vh,8px)] w-[max(1.5vh,8px)]"
              style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
              aria-hidden="true"
            />
            <span
              className="pointer-events-none absolute -bottom-[max(0.75vh,4px)] -left-[max(0.75vh,4px)] z-[100] h-[max(1.5vh,8px)] w-[max(1.5vh,8px)]"
              style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
              aria-hidden="true"
            />

            <PlayerSongControl
              toolbarRef={toolbarRef}
              flashLandscapeToolbar={flashLandscapeToolbar}
              isLandscapeShort={isLandscapeShort}
              landscapeToolbarVisible={landscapeToolbarVisible}
              toolbarScrollable={toolbarScrollable}
              isPortraitMobile={isPortraitMobile}
              toolbarTone={toolbarTone}
              desktopLyricView={desktopLyricView}
              lyricPanelVisible={lyricPanelVisible}
              onToggleDesktopLyricView={() => setDesktopLyricView((v) => !v)}
              hasRomaLyric={hasRomaLyric}
              lyricRoma={lyricRoma}
              onToggleLyricRoma={() => setLyricRoma((v) => !v)}
              hasTransLyric={hasTransLyric}
              lyricTrans={lyricTrans}
              onToggleLyricTrans={() => setLyricTrans((v) => !v)}
              bgVideoReady={bgVideoReady}
              onEnterImmersive={enterImmersive}
              canLike={canLike}
              liked={liked}
              onLike={handleLike}
              isHost={isHost}
              playMode={playMode}
              onTogglePlayMode={handleTogglePlayMode}
              canComment={canComment}
              rightPanelMode={rightPanelMode}
              commentBadge={commentBadge}
              onToggleCommentPanel={() => {
                setRightPanelMode((v) => (v === 0 ? 1 : 0))
                setDesktopLyricView(true)
              }}
              songId={songId}
              onAddMusicVideo={() => setShowMusicVideo(true)}
              getBiliSourceUrl={buildBiliSourceUrl}
              isBiliSong={isBiliSong}
              biliDanmakuEnabled={biliDanmakuEnabled}
              onToggleDanmaku={() =>
                setMusicSettings({ biliDanmakuEnabled: !biliDanmakuEnabled })
              }
              onOpenNcmSearch={() => setNcmSearchOpen(true)}
              biliBvid={biliBvid}
              biliCollected={biliCollected}
              biliCollectedMark={biliCollectedMark}
              biliLikeFavTitle={biliLikeFavTitle}
              biliCollecting={biliCollecting}
              onBiliCollect={handleBiliCollect}
              onOpenBiliFavModal={() => setBiliFavModalOpen(true)}
              queuePopupOpen={queuePopupOpen}
              onToggleQueuePopup={() => setQueuePopupOpen(!queuePopupOpen)}
              queuePlacement={toolbarScrollable ? 'sheet' : 'side'}
              socket={socket}
              roomId={roomId}
              canManage={canManage ?? isHost}
              onOpenSettings={() => setShowSettings(true)}
              uiTone={uiTone}
              onToggleUiTone={togglePlayerUiTone}
              isFullscreen={isFullscreen}
              onToggleFullscreen={toggleFullscreen}
              onClose={closePlayerOverlay}
            />

            
            <PlayerCardFace
              uiTone={uiTone}
              uiFade={uiFade}
              isPortraitMobile={isPortraitMobile}
              isLandscapeShort={isLandscapeShort}
              cover={cover}
              coverAlt={currentSong?.name ?? ''}
              isBiliSong={isBiliSong}
              biliCoverShape={biliCoverShape}
              songName={songName}
              artist={artist}
              songSwitching={songSwitching}
              onSongNameDoubleClick={handleSongNameDoubleClick}
              onPrev={handlePrev}
              onPlayPause={handlePlayPause}
              onNext={handleNext}
              canControl={canControl}
              isPlaying={isPlaying}
              durationSec={durationSec}
              currentKey={currentKey}
              seekLock={seekLock}
              onSeek={seekWithLock}
              onRequestSeek={handleViewerSeek}
              audioVisualizer={audioVisualizer}
              getAudio={getAudio}
              volume={volume}
              volumeDragging={volumeDragging}
              volumeTrackRef={volumeTrackRef}
              onVolumePointerDown={handleVolumePointerDown}
            />
          </div>

          
          {isPortraitMobile && (
            <PlayerMobileToolbarRow
              toolbarTone={toolbarTone}
              mobileLyricViewActive={mobileLyricViewActive}
              onToggleMobileLyricView={() => setMobileLyricView((v) => !v)}
              hasRomaLyric={hasRomaLyric}
              lyricRoma={lyricRoma}
              onToggleLyricRoma={() => setLyricRoma((v) => !v)}
              hasTransLyric={hasTransLyric}
              lyricTrans={lyricTrans}
              onToggleLyricTrans={() => setLyricTrans((v) => !v)}
              bgVideoReady={bgVideoReady}
              onEnterImmersive={enterImmersive}
              canLike={canLike}
              liked={liked}
              onLike={handleLike}
              isHost={isHost}
              playMode={playMode}
              onTogglePlayMode={handleTogglePlayMode}
              canComment={canComment}
              rightPanelMode={rightPanelMode}
              commentBadge={commentBadge}
              onToggleCommentPanel={() => {
                setRightPanelMode((v) => (v === 0 ? 1 : 0))
                setMobileLyricView(true)
              }}
              songId={songId}
              onAddMusicVideo={() => setShowMusicVideo(true)}
              getBiliSourceUrl={buildBiliSourceUrl}
              queuePopupOpen={queuePopupOpen}
              onToggleQueuePopup={() => setQueuePopupOpen(!queuePopupOpen)}
              socket={socket}
              roomId={roomId}
              canManage={canManage ?? isHost}
              onOpenSettings={() => setShowSettings(true)}
              uiTone={uiTone}
              onToggleUiTone={togglePlayerUiTone}
              isFullscreen={isFullscreen}
              onToggleFullscreen={toggleFullscreen}
            />
          )}
          
          {/* wrapper 无 opacity/transform，避免成为 Backdrop Root */}
          {(isPortraitMobile ? mobileLyricViewActive : desktopLyricView) &&
            lyricPanelVisible && (
              <div
                className={cn(
                  'relative flex min-h-0 min-w-0',
                  isPortraitMobile ? 'w-full flex-1' : 'h-full flex-1'
                )}
              >
                <PlayerLyricPanelShell
                  isPortraitMobile={isPortraitMobile}
                  lyricRevealed={lyricRevealed}
                  uiTone={uiTone}
                  uiFade={uiFade}
                  rightPanelMode={rightPanelMode}
                  currentBiliBvid={currentBiliBvid}
                  lyricOriginal={lyricOriginal}
                  lyricRoma={lyricRoma}
                  showTranslation={showTranslation}
                  lines={displayLyricLines}
                  activeIndex={activeLyricIndex}
                  emptyMode={emptyMode}
                  lyricSize={lyricSize}
                  tlyricSize={tlyricSize}
                  rlyricSize={rlyricSize}
                  interludeThresholdSec={lyricInterlude}
                  lyricBlur={lyricBlur}
                  lyricBlurPx={lyricBlurLevel}
                  lyricMaskOpacityPct={lyricMaskOpacity}
                  lyricMaskBlur={lyricMaskBlur}
                  onSeek={handleLyricSeek}
                  onUpdateLineOffset={handleUpdateLineOffset}
                  qualityLabel={qualityLabel}
                />
              </div>
            )}
        </div>
      )}
      
      {showMusicVideo && (
        <MusicVideoModal
          songId={songId ?? -1}
          songName={songName}
          onClose={() => setShowMusicVideo(false)}
        />
      )}

      
      {showSettings && !immersive && (
        <PlayerSettingsModal onDismiss={() => setShowSettings(false)} />
      )}

      
      {ncmSearchOpen && (
        <NcmSearchModal
          open
          sourceTitle={currentSong?.name ?? ''}
          onClose={() => setNcmSearchOpen(false)}
        />
      )}

      
      <BiliFavCollectModal
        open={biliFavModalOpen}
        bvid={currentSong?.biliBvid ?? ''}
        onCollected={(bvid, folder) =>
          setBiliCollectedMark({ bvid, folder: folder ?? biliLikeFavTitle })
        }
        onClose={() => setBiliFavModalOpen(false)}
      />
    </div>
  )
}
