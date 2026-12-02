import { getApiUrl } from '@/lib/api'
import { musicCoverUrl } from '../utils/neteaseImage'
/**
 * 底部播放控制栏：悬浮卡片，左侧歌曲信息 + 右侧播放控制、音量与功能图标
 * 进度按 0.5s 量化订阅；观众操作走控制申请；B站 歌的部分图标切换为收藏夹入口
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CirclePlus,
  Disc3,
  Heart,
  ListMusic,
  Repeat,
  Repeat1,
  Shuffle,
  ListEnd,
} from 'lucide-react'
import { apiGet, apiPost } from '../musicApi'
import { message } from '@/components/ui/message'
import { useMusicStore } from '../store'
import {
  normalizeBiliLikeFavTitle,
  useMusicSettingsStore,
} from '../store-settings'
import { useMusicPlayer } from '../hooks/useMusicPlayer'
import { usePlaybackPosition } from '../hooks/usePlaybackPosition'
import { useVolumeSliderDrag } from '../hooks/useVolumeSliderDrag'
import { OverflowMarquee } from './OverflowMarquee'
import { BiliFavCollectModal } from './BiliFavCollectModal'
import {
  ControlNextIcon,
  ControlPauseIcon,
  ControlPlayIcon,
  ControlPrevIcon,
} from './PlayerControlIcons'
import { AddToPlaylistModal } from './AddToPlaylistModal'
import { prefetchUserPlaylists } from '../userPlaylists'
import { prefetchBiliFavFolders } from '@/modules/bilibili/bilibiliApi'
import { cn, formatDuration } from '@/lib/utils'
import { PLAY_MODE_ORDER } from '../constants'
import { t } from '@/i18n'

export function MusicWidgetBar() {
  const {
    togglePlay,
    next,
    prev,
    seek,
    requestControl,
    canControl,
    currentSong,
    isPlaying,
    playMode,
    setPlayMode,
    volume,
    setVolume,
  } = useMusicPlayer()
  // 进度按 0.5s 量化订阅，避免整条控制栏高频重渲染
  const positionSec = usePlaybackPosition(0.5)

  const setPlayerOverlayOpen = useMusicStore((s) => s.setPlayerOverlayOpen)
  const setQueuePopupOpen = useMusicStore((s) => s.setQueuePopupOpen)
  const setPendingAlbumDetail = useMusicStore((s) => s.setPendingAlbumDetail)
  const setPage = useMusicStore((s) => s.setPage)
  const loginStatus = useMusicStore((s) => s.loginStatus)

  const durationSec = currentSong ? currentSong.durationMs / 1000 : 0
  const progressRatio =
    durationSec > 0 ? Math.min(1, Math.max(0, positionSec / durationSec)) : 0
  const progressRef = useRef<HTMLDivElement>(null)

  const computeTimeFromClientX = useCallback(
    (clientX: number): number => {
      const el = progressRef.current
      if (!el || durationSec <= 0) return 0
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0) return 0
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
      return ratio * durationSec
    },
    [durationSec]
  )

  /** 拖动进度：canControl 直接 seek，观众走控制申请；拖动期无过渡，松手后 0.5s 跟播 */
  const [dragPreviewSec, setDragPreviewSec] = useState<number | null>(null)
  const handleProgressPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (durationSec <= 0) return
      e.preventDefault()
      e.stopPropagation()
      setDragPreviewSec(computeTimeFromClientX(e.clientX))
      const handleMove = (ev: PointerEvent) => {
        setDragPreviewSec(computeTimeFromClientX(ev.clientX))
      }
      const handleUp = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', handleMove)
        window.removeEventListener('pointerup', handleUp)
        const target = computeTimeFromClientX(ev.clientX)
        if (canControl) seek(target)
        else requestControl('seek', target)
        setDragPreviewSec(null)
      }
      window.addEventListener('pointermove', handleMove)
      window.addEventListener('pointerup', handleUp)
    },
    [canControl, durationSec, seek, requestControl, computeTimeFromClientX]
  )

  const handlePlayPause = useCallback(() => {
    if (canControl) togglePlay()
    else requestControl(isPlaying ? 'pause' : 'play')
  }, [canControl, togglePlay, requestControl, isPlaying])

  const handleNext = useCallback(() => {
    if (canControl) next()
    else requestControl('next')
  }, [canControl, next, requestControl])

  const handlePrev = useCallback(() => {
    if (canControl) prev()
    else requestControl('prev')
  }, [canControl, prev, requestControl])

  /** 播放模式循环，仅直接控制权持有者可切换 */
  const cyclePlayMode = useCallback(() => {
    if (!canControl) return
    const idx = PLAY_MODE_ORDER.indexOf(playMode)
    setPlayMode(PLAY_MODE_ORDER[(idx + 1) % PLAY_MODE_ORDER.length])
  }, [canControl, playMode, setPlayMode])

  // 音量仅本地生效，不参与房间同步
  // 拖动时锁定页面滚动与文本选择
  const { volumeTrackRef, volumeDragging, handleVolumePointerDown } =
    useVolumeSliderDrag(setVolume)

  const songId = currentSong?.songId ?? null
  const canLike = loginStatus.loggedIn && songId != null && songId > 0
  const [liked, setLiked] = useState(false)
  const [likeBusy, setLikeBusy] = useState(false)

  // /account 取 uid，再查 /likelist 取已喜欢的 id
  useEffect(() => {
    if (!canLike || songId == null) return
    let cancelled = false
    const query = async () => {
      try {
        const acc = await apiGet<{
          account?: { id?: number }
          profile?: { userId?: number }
        }>(`/api/music/ncm/user/account?timestamp=${Date.now()}`)
        if (cancelled) return
        const uid = acc?.data?.account?.id ?? acc?.data?.profile?.userId
        if (!uid) return
        const list = await apiGet<{ ids?: number[] }>(
          `/api/music/ncm/likelist?uid=${uid}&timestamp=${Date.now()}`
        )
        if (cancelled) return
        const ids = list?.data?.ids ?? []
        if (Array.isArray(ids)) setLiked(ids.includes(songId))
      } catch {
        // 静默失败：按钮仍可点（乐观更新），仅初始状态未知
      }
    }
    void query()
    return () => {
      cancelled = true
    }
  }, [canLike, songId])

  /** 切歌时重置喜欢乐观态，在 render 期处理 */
  const [prevLikedSongId, setPrevLikedSongId] = useState<number | null>(songId)
  if (prevLikedSongId !== songId) {
    setPrevLikedSongId(songId)
    setLiked(false)
    setLikeBusy(false)
  }

  const handleLike = useCallback(async () => {
    if (!canLike || songId == null || likeBusy) return
    const nextLiked = !liked
    setLiked(nextLiked)
    setLikeBusy(true)
    try {
      await apiGet(
        `/api/music/ncm/like?id=${songId}&like=${nextLiked}&timestamp=${Date.now()}`
      )
    } catch {
      setLiked(!nextLiked)
    } finally {
      setLikeBusy(false)
    }
  }, [canLike, songId, liked, likeBusy])

  const [addPlaylistOpen, setAddPlaylistOpen] = useState(false)

  // B站 歌：添加歌单与专辑按钮切换为收藏夹与红心入口
  const isBiliSong = currentSong?.biliBvid != null
  /** 红心一键收藏的目标收藏夹（播放页设置「红心收藏夹」，默认 Music） */
  const biliLikeFavTitle = normalizeBiliLikeFavTitle(
    useMusicSettingsStore((s) => s.biliLikeFavTitle)
  )
  const [biliFavModalOpen, setBiliFavModalOpen] = useState(false)
  const [biliCollecting, setBiliCollecting] = useState(false)
  /** 会话内已收藏记录：bvid + 收藏夹名；换视频或换收藏夹后红心空心 */
  const [biliCollectedMark, setBiliCollectedMark] = useState<{
    bvid: string
    folder: string
  } | null>(null)
  const biliCollected =
    isBiliSong &&
    currentSong?.biliBvid != null &&
    biliCollectedMark?.bvid === currentSong.biliBvid &&
    biliCollectedMark.folder === biliLikeFavTitle
  /** 同一视频与收藏夹时点击取消收藏，否则收藏 */
  const handleBiliCollect = useCallback(async () => {
    const bvid = currentSong?.biliBvid
    if (!bvid || biliCollecting) return
    const collected =
      biliCollectedMark?.bvid === bvid &&
      biliCollectedMark.folder === biliLikeFavTitle
    setBiliCollecting(true)
    try {
      const { data, ok } = await apiPost<{
        success?: boolean
        message?: string
        folderTitle?: string
      }>('/api/stream/bilibili/fav/collect', {
        bvid,
        folderTitle: biliLikeFavTitle,
        action: collected ? 'remove' : 'add',
      })
      if (!ok || data?.success === false) {
        throw new Error(
          data?.message || (collected ? t('取消收藏失败') : t('收藏失败'))
        )
      }
      if (collected) {
        setBiliCollectedMark(null)
        message.success(
          t('已取消收藏「{{value}}」', {
            value: data?.folderTitle || biliLikeFavTitle,
          })
        )
      } else {
        setBiliCollectedMark({ bvid, folder: biliLikeFavTitle })
        message.success(
          t('已收藏到「{{value}}」', {
            value: data?.folderTitle || biliLikeFavTitle,
          })
        )
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : t('操作失败'))
    } finally {
      setBiliCollecting(false)
    }
  }, [currentSong, biliCollecting, biliCollectedMark, biliLikeFavTitle])

  const handleToAlbum = useCallback(async () => {
    if (!currentSong || currentSong.songId <= 0) return
    try {
      const { data } = await apiGet<{
        songs?: Array<{ al?: { id?: number; name?: string; picUrl?: string } }>
      }>(
        `/api/music/ncm/song/detail?ids=${currentSong.songId}&timestamp=${Date.now()}`
      )
      const album = data?.songs?.[0]?.al
      if (!album?.id) {
        message.info(t('该歌曲暂无专辑信息'))
        return
      }
      // 写入待打开详情并切到我的音乐页，由 MusicMyPage 消费
      setPendingAlbumDetail({
        id: album.id,
        name: album.name || t('专辑'),
        cover: album.picUrl,
      })
      setPage('mymusic')
    } catch (err) {
      console.error('[MusicWidgetBar] 专辑解析失败:', err)
      message.info(t('该歌曲暂无专辑信息'))
    }
  }, [currentSong, setPendingAlbumDetail, setPage])

  const cover = musicCoverUrl(currentSong?.cover, 120, getApiUrl())
  const songName = currentSong?.name ?? t('一起听')
  const artist = currentSong?.artist ?? ''

  /** 播放模式图标（4 态） */
  const PlayModeIcon =
    playMode === 'repeat-one'
      ? Repeat1
      : playMode === 'shuffle'
        ? Shuffle
        : playMode === 'order'
          ? ListEnd
          : Repeat

  return (
    <div
      className="glass-card relative flex h-[65px] items-center"
      style={
        {
          // 玻璃条体用 --lt-glass-* 文字色，不跟随全局壁纸文字切换
          '--md-sys-color-on-surface': 'var(--lt-glass-on-surface)',
          '--md-sys-color-on-surface-variant':
            'var(--lt-glass-on-surface-variant)',
          '--md-sys-color-outline': 'var(--lt-glass-outline)',
          '--md-sys-color-outline-variant': 'var(--lt-glass-outline-variant)',
          boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)',
        } as React.CSSProperties
      }
    >
      {/* 底部细进度条 */}
      {/* 条体锚定底边，加粗时只向上扩展；左右缩进圆角半径 */}
      <div
        className="pointer-events-none absolute bottom-0 right-0 left-0 z-10 group"
        style={{
          left: 'var(--md-sys-shape-corner)',
          right: 'var(--md-sys-shape-corner)',
        }}
      >
        {/* 手机端 14px 透明热区：2.5px 薄条触屏难点中 */}
        <div
          ref={progressRef}
          role="slider"
          aria-label={
            canControl ? t('播放进度') : t('播放进度（仅房主可拖动）')
          }
          aria-valuemin={0}
          aria-valuemax={Math.round(durationSec)}
          aria-valuenow={Math.round(positionSec)}
          aria-disabled={!canControl}
          className={cn(
            // touch-slider：触屏拖动时禁止页面滚动
            'touch-slider pointer-events-auto relative w-full',
            canControl && 'cursor-pointer'
          )}
          onPointerDown={handleProgressPointerDown}
        >
          {/* 视觉条：默认 2.5px，hover（桌面）/拖动中（含触屏）加粗至 13px */}
          <div
            className={cn(
              'relative w-full transition-all duration-200 group-hover:h-[13px]',
              dragPreviewSec != null ? 'h-[13px]' : 'h-[2.5px]'
            )}
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 12%, transparent)',
            }}
          >
            <div
              className="absolute left-0 top-0 h-full bg-[var(--md-sys-color-primary)]"
              style={{
                // 拖动预览即时跟手，松手后 0.5s 跟播
                width: `${
                  (dragPreviewSec != null && durationSec > 0
                    ? Math.min(1, Math.max(0, dragPreviewSec / durationSec))
                    : progressRatio) * 100
                }%`,
                transition:
                  dragPreviewSec != null ? 'none' : 'width 0.5s linear',
              }}
            />
            {/* hover 显示当前/总时长，垂直居中于加粗条内 */}
            <div className="pointer-events-none absolute inset-y-0 left-1 hidden items-center px-0.5 text-[9px] font-bold leading-none tabular-nums text-white group-hover:flex">
              {formatDuration(positionSec)} / {formatDuration(durationSec)}
            </div>
          </div>
        </div>
      </div>

      {/* 左侧：封面与歌曲信息 */}
      <div className="ml-[17px] flex min-w-0 flex-1 items-center max-md:ml-3">
        {/* 封面：点击打开完整播放器覆盖层；hover 黑色遮罩 + 箭头从底部滑入 */}
        <button
          type="button"
          disabled={!cover}
          className={cn(
            'group/cover relative h-[45px] w-[45px] shrink-0 overflow-hidden border',
            cover ? 'cursor-pointer' : 'cursor-default'
          )}
          style={{
            borderColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
            backgroundColor: 'var(--md-sys-color-surface-container-high)',
          }}
          onClick={cover ? () => setPlayerOverlayOpen(true) : undefined}
          title={cover ? t('打开完整播放器') : undefined}
          aria-label={cover ? t('打开完整播放器') : undefined}
        >
          {cover ? (
            <img src={cover} alt="" className="h-full w-full object-cover" />
          ) : (
            <ListMusic
              className="m-auto h-4 w-4 opacity-40"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            />
          )}
          {/* hover 遮罩与上箭头 */}
          {cover && (
            <span
              className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 group-hover/cover:opacity-100"
              style={{
                backgroundColor: 'color-mix(in srgb, black 50%, transparent)',
              }}
            >
              <svg
                viewBox="0 0 1024 1024"
                className="h-[40%] w-[40%] -translate-y-[120%] transition-transform duration-200 ease-[cubic-bezier(0,1.06,0.77,0.99)] group-hover/cover:translate-y-0"
                aria-hidden="true"
              >
                <path
                  d="M960.1 699.7l-72.8 72.8L512 397.1 136.7 772.5l-72.8-72.8L512 251.5z"
                  fill="#ffffff"
                />
              </svg>
            </span>
          )}
        </button>
        {/* 歌名跑马灯与歌手；手机端自适应宽度，避免挤压右侧控制区 */}
        <div className="ml-2 w-[175px] min-w-0 select-text max-md:w-auto max-md:flex-1 max-md:max-w-[150px]">
          <OverflowMarquee
            text={songName}
            className="block h-[18px] text-[14px] font-bold leading-[18px] text-[var(--md-sys-color-on-surface)]"
          />
          <div className="truncate text-[10px] leading-snug text-[var(--md-sys-color-on-surface-variant)]">
            {artist}
          </div>
        </div>
      </div>

      {/* 右侧控制区：手机端隐藏音量条与次要图标，避免定宽溢出小屏 */}
      <div className="flex w-[476px] max-w-[calc(100%-245px)] shrink-0 items-center max-md:w-auto max-md:max-w-none">
        {/* 上一首 / 播放暂停 / 下一首 */}
        <div className="flex w-[126px] shrink-0 items-center px-[18px] max-md:w-auto max-md:px-1">
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90"
            onClick={handlePrev}
            title={canControl ? t('上一首') : t('向房主申请切换上一首')}
            aria-label={t('上一首')}
          >
            <ControlPrevIcon className="h-5 w-5" />
          </button>
          <button
            type="button"
            className="mx-[15px] flex h-6 w-6 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90 max-md:mx-[7px]"
            onClick={handlePlayPause}
            title={
              canControl
                ? isPlaying
                  ? t('暂停')
                  : t('播放')
                : isPlaying
                  ? t('申请暂停')
                  : t('申请继续播放')
            }
            aria-label={t('播放或暂停')}
          >
            {isPlaying ? (
              <ControlPauseIcon className="h-5 w-5" />
            ) : (
              <ControlPlayIcon className="h-5 w-5" />
            )}
          </button>
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90"
            onClick={handleNext}
            title={canControl ? t('下一首') : t('向房主申请切换下一首')}
            aria-label={t('下一首')}
          >
            <ControlNextIcon className="h-5 w-5" />
          </button>
        </div>

        {/* 音量滑条：手机端隐藏，用系统音量或完整播放器调节 */}
        <div className="w-[120px] shrink-0 max-md:hidden">
          <div className="relative h-[7px]">
            <div
              ref={volumeTrackRef}
              role="slider"
              aria-label={t('音量')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(volume * 100)}
              className="touch-slider relative h-[7px] cursor-pointer"
              style={{
                border: '1px solid var(--md-sys-color-on-surface)',
                boxShadow: '0 0 0 0.5px var(--md-sys-color-on-surface)',
              }}
              onPointerDown={handleVolumePointerDown}
            >
              <div
                className="absolute left-0 top-0 h-full bg-[var(--md-sys-color-on-surface)]"
                style={{
                  width: `${volume * 100}%`,
                  transition: volumeDragging ? 'none' : 'width 0.3s linear',
                }}
              />
            </div>
            <div className="absolute -top-[10px] left-0 flex items-center">
              <span className="mr-1.5 text-[8px] tracking-widest text-[var(--md-sys-color-on-surface-variant)]">
                VOLUME
              </span>
              <span
                className="text-[8px] tabular-nums"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
              >
                {Math.round(volume * 100)}
              </span>
            </div>
          </div>
        </div>

        {/* 功能图标：手机端仅保留喜欢与队列 */}
        <div className="flex w-[230px] shrink-0 items-center justify-evenly max-md:w-auto max-md:gap-3 max-md:pr-3.5">
          {/* 喜欢 */}
          {canLike && (
            <button
              type="button"
              className="flex h-5 w-5 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90"
              onClick={() => void handleLike()}
              title={liked ? t('取消喜欢') : t('喜欢')}
              aria-label={liked ? t('取消喜欢') : t('喜欢')}
            >
              {liked ? (
                <Heart className="h-5 w-5" fill="#E5404F" stroke="none" />
              ) : (
                <Heart className="h-5 w-5" />
              )}
            </button>
          )}
          {/* 添加到歌单；B站 歌切换为收藏夹入口，手机端隐藏 */}
          {(isBiliSong
            ? currentSong?.biliBvid != null
            : loginStatus.loggedIn && currentSong != null) && (
            <button
              type="button"
              className="flex h-5 w-5 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90 max-md:hidden"
              // hover 预取：网易云取自建歌单，B站 取收藏夹
              onPointerEnter={() => {
                if (isBiliSong) void prefetchBiliFavFolders()
                else void prefetchUserPlaylists()
              }}
              onClick={() => {
                if (isBiliSong) {
                  setBiliFavModalOpen(true)
                } else {
                  void prefetchUserPlaylists()
                  setAddPlaylistOpen(true)
                }
              }}
              title={
                isBiliSong ? t('添加到哔哩哔哩收藏夹') : t('添加到我的歌单')
              }
              aria-label={
                isBiliSong ? t('添加到哔哩哔哩收藏夹') : t('添加到我的歌单')
              }
            >
              <CirclePlus className="h-5 w-5" />
            </button>
          )}
          {/* 专辑入口；B站 歌切换为红心收藏，手机端隐藏 */}
          {currentSong &&
            (isBiliSong ? (
              <button
                type="button"
                className="flex h-5 w-5 items-center justify-center transition-transform hover:opacity-70 active:scale-90 max-md:hidden"
                onClick={() => void handleBiliCollect()}
                disabled={biliCollecting}
                title={
                  biliCollected
                    ? t(
                        '已收藏到哔哩哔哩「{{biliLikeFavTitle}}」收藏夹；点击取消收藏',
                        { biliLikeFavTitle }
                      )
                    : t('收藏到哔哩哔哩「{{biliLikeFavTitle}}」收藏夹', {
                        biliLikeFavTitle,
                      })
                }
                aria-label={
                  biliCollected
                    ? t(
                        '已收藏到哔哩哔哩 {{biliLikeFavTitle}} 收藏夹，点击取消收藏',
                        { biliLikeFavTitle }
                      )
                    : t('收藏到哔哩哔哩 {{biliLikeFavTitle}} 收藏夹', {
                        biliLikeFavTitle,
                      })
                }
              >
                <Heart
                  className={cn('h-5 w-5', biliCollecting && 'animate-pulse')}
                  fill={biliCollected ? '#E5404F' : 'none'}
                  stroke={biliCollected ? 'none' : 'currentColor'}
                />
              </button>
            ) : (
              <button
                type="button"
                className="flex h-5 w-5 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90 max-md:hidden"
                onClick={() => void handleToAlbum()}
                title={t('查看专辑')}
                aria-label={t('查看专辑')}
              >
                <Disc3 className="h-5 w-5" />
              </button>
            ))}
          {/* 播放模式：仅直接控制权可切，手机端隐藏 */}
          <button
            type="button"
            className={cn(
              'flex h-5 w-5 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90 max-md:hidden',
              !canControl && 'cursor-default opacity-50'
            )}
            onClick={cyclePlayMode}
            title={
              canControl
                ? playMode === 'sequence'
                  ? t('顺序循环')
                  : playMode === 'order'
                    ? t('按顺序播放')
                    : playMode === 'repeat-one'
                      ? t('单曲循环')
                      : t('随机播放')
                : t('仅房主可切换播放模式')
            }
            aria-label={t('切换播放模式')}
          >
            <PlayModeIcon className="h-5 w-5" />
          </button>
          {/* 队列弹窗 */}
          <button
            type="button"
            className="flex h-5 w-5 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-70 active:scale-90"
            onClick={() => setQueuePopupOpen(true)}
            title={t('播放队列')}
            aria-label={t('播放队列')}
          >
            <ListMusic className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* 右上角圆点装饰 */}
      <span
        className="absolute right-1.5 top-1.5 h-[5px] w-[5px] rounded-full"
        style={{ backgroundColor: 'rgba(160, 160, 160, 0.7)' }}
        aria-hidden="true"
      />

      {/* 添加到歌单弹窗 */}
      <AddToPlaylistModal
        open={addPlaylistOpen}
        song={
          currentSong
            ? { songId: currentSong.songId, name: currentSong.name }
            : null
        }
        onClose={() => setAddPlaylistOpen(false)}
      />

      {/* B站 收藏夹选择弹窗 */}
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
