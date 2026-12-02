/**
 * 播放卡右侧 50px 悬出工具栏：专列恒定预留，歌词面板不与其重叠
 * 桌面 hover 显隐；手机横屏触摸亮起 3s；竖屏隐藏，改用卡片下方工具行
 */
import type { RefObject } from 'react'
import type { Socket } from 'socket.io-client'
import {
  AlignLeft,
  ChevronDown,
  Contrast,
  ExternalLink,
  Film,
  FolderPlus,
  Heart,
  ListMusic,
  Maximize,
  Minimize,
  MonitorPlay,
  Search,
  Settings,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { prefetchBiliFavFolders } from '@/modules/bilibili/bilibiliApi'
import { MusicQueuePopup } from './MusicQueuePopup'
import {
  DanmakuTvIcon,
  LikeFilledIcon,
  LikeOutlineIcon,
  PlayModeIcon,
  RomanLyricIcon,
  TransLyricIcon,
} from './PlayerControlIcons'
import { TOOLBAR_TONE_VARS, type PlayerUiTone } from '../utils/playerTone'
import { PLAY_MODE_META } from '../constants'
import { badgeWidth } from '../utils/commentBadge'
import type { PlayMode } from '../types'
import { t } from '@/i18n'

/** B站 收藏标记，与 useSongFavorite 会话回显同形 */
export interface BiliCollectedMark {
  bvid: string
  folder: string
  folderId?: number
}

export interface PlayerSongControlProps {
  /** 容器 ref（useToolbarScrollable 的限高滚动测量目标） */
  toolbarRef: RefObject<HTMLDivElement | null>
  /** 指针按下时亮起横屏工具栏（手机横屏触摸 3s 显隐） */
  flashLandscapeToolbar: () => void
  isLandscapeShort: boolean
  landscapeToolbarVisible: boolean
  /** 限高滚动激活（overflow-y-auto；队列弹窗随之切 fixed sheet） */
  toolbarScrollable: boolean
  /** 手机竖屏整列隐藏（卡片全宽后 50px 悬出区会出屏） */
  isPortraitMobile: boolean
  /** 工具栏色调（跟随主题深浅，不跟播放页 UI 开关） */
  toolbarTone: PlayerUiTone

  desktopLyricView: boolean
  lyricPanelVisible: boolean
  onToggleDesktopLyricView: () => void
  hasRomaLyric: boolean
  lyricRoma: boolean
  onToggleLyricRoma: () => void
  hasTransLyric: boolean
  lyricTrans: boolean
  onToggleLyricTrans: () => void

  bgVideoReady: boolean
  onEnterImmersive: () => void

  canLike: boolean
  liked: boolean
  onLike: () => void

  isHost: boolean
  playMode: PlayMode
  onTogglePlayMode: () => void

  canComment: boolean
  rightPanelMode: 0 | 1
  commentBadge: string
  onToggleCommentPanel: () => void

  songId?: number
  onAddMusicVideo: () => void

  /** B站 原视频链接：命令式读取当前播放进度（?t= 续看），渲染期仅判空 */
  getBiliSourceUrl: () => string | null

  isBiliSong: boolean
  biliDanmakuEnabled: boolean
  onToggleDanmaku: () => void

  onOpenNcmSearch: () => void

  biliBvid: string | null
  biliCollected: boolean
  biliCollectedMark: BiliCollectedMark | null
  biliLikeFavTitle: string
  biliCollecting: boolean
  onBiliCollect: () => void
  onOpenBiliFavModal: () => void

  queuePopupOpen: boolean
  onToggleQueuePopup: () => void
  queuePlacement: 'side' | 'sheet'
  socket: Socket | null
  roomId: string
  /** 队列管理权限（父级已按 canManage ?? isHost 归一） */
  canManage: boolean

  onOpenSettings: () => void
  uiTone: PlayerUiTone
  onToggleUiTone: () => void
  isFullscreen: boolean
  onToggleFullscreen: () => void
  onClose: () => void
}

export function PlayerSongControl({
  toolbarRef,
  flashLandscapeToolbar,
  isLandscapeShort,
  landscapeToolbarVisible,
  toolbarScrollable,
  isPortraitMobile,
  toolbarTone,
  desktopLyricView,
  lyricPanelVisible,
  onToggleDesktopLyricView,
  hasRomaLyric,
  lyricRoma,
  onToggleLyricRoma,
  hasTransLyric,
  lyricTrans,
  onToggleLyricTrans,
  bgVideoReady,
  onEnterImmersive,
  canLike,
  liked,
  onLike,
  isHost,
  playMode,
  onTogglePlayMode,
  canComment,
  rightPanelMode,
  commentBadge,
  onToggleCommentPanel,
  songId,
  onAddMusicVideo,
  getBiliSourceUrl,
  isBiliSong,
  biliDanmakuEnabled,
  onToggleDanmaku,
  onOpenNcmSearch,
  biliBvid,
  biliCollected,
  biliCollectedMark,
  biliLikeFavTitle,
  biliCollecting,
  onBiliCollect,
  onOpenBiliFavModal,
  queuePopupOpen,
  onToggleQueuePopup,
  queuePlacement,
  socket,
  roomId,
  canManage,
  onOpenSettings,
  uiTone,
  onToggleUiTone,
  isFullscreen,
  onToggleFullscreen,
  onClose,
}: PlayerSongControlProps) {
  return (
    <div
      ref={toolbarRef}
      onPointerDown={flashLandscapeToolbar}
      className={cn(
        'lt-icon-outline absolute bottom-[max(2vh,10px)] right-[-50px] z-[10] flex w-[50px] flex-col items-center gap-[max(3vh,14px)]',
        // 桌面基态常隐，hover 显形；手机横屏触摸亮起 3s 后淡出，触屏无 hover
        isLandscapeShort
          ? cn(
              'transition-opacity duration-300',
              landscapeToolbarVisible
                ? 'opacity-100'
                : 'pointer-events-none opacity-0'
            )
          : cn(
              'lt-touch-visible opacity-0 focus-within:opacity-100',
              'group-hover:animate-[song-control-in_0.3s_both]'
            ),
        'max-h-full',
        toolbarScrollable && 'overflow-y-auto hide-scrollbar',
        isPortraitMobile && 'hidden'
      )}
      style={{
        color: 'var(--md-sys-color-on-surface)',
        ...TOOLBAR_TONE_VARS[toolbarTone],
      }}
    >
      {/* 歌词显隐：无歌词曲目时面板收起，图标同步呈关闭态 */}
      <button
        type="button"
        onClick={onToggleDesktopLyricView}
        className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90"
        style={{
          color:
            desktopLyricView && lyricPanelVisible
              ? 'var(--md-sys-color-on-surface)'
              : 'var(--md-sys-color-on-surface-variant)',
        }}
        title={
          desktopLyricView && lyricPanelVisible ? t('隐藏歌词') : t('显示歌词')
        }
        aria-label={t('切换歌词显示')}
        aria-pressed={desktopLyricView && lyricPanelVisible}
      >
        <AlignLeft className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
      </button>
      {hasRomaLyric && (
        <button
          type="button"
          onClick={onToggleLyricRoma}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90"
          style={{
            color: lyricRoma
              ? 'var(--md-sys-color-on-surface)'
              : 'var(--md-sys-color-on-surface-variant)',
          }}
          title={lyricRoma ? t('隐藏罗马音') : t('显示罗马音')}
          aria-label={t('切换罗马音显示')}
        >
          <RomanLyricIcon className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
      )}
      {hasTransLyric && (
        <button
          type="button"
          onClick={onToggleLyricTrans}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90"
          style={{
            color: lyricTrans
              ? 'var(--md-sys-color-on-surface)'
              : 'var(--md-sys-color-on-surface-variant)',
          }}
          title={lyricTrans ? t('隐藏翻译') : t('显示翻译')}
          aria-label={t('切换翻译显示')}
        >
          <TransLyricIcon className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
      )}
      {/* 纯净模式：背景视频就绪时可用；immersive 时整个面板已隐藏 */}
      {bgVideoReady && (
        <button
          type="button"
          onClick={onEnterImmersive}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
          title={t('纯净模式：隐藏全部界面，仅显示背景视频')}
          aria-label={t('进入纯净模式')}
        >
          <MonitorPlay className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
      )}
      {canLike && (
        <button
          type="button"
          onClick={() => void onLike()}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90"
          style={{
            color: liked
              ? 'var(--md-sys-color-error)'
              : 'var(--md-sys-color-on-surface)',
          }}
          title={liked ? t('取消喜欢') : t('喜欢这首歌')}
          aria-label={liked ? t('取消喜欢') : t('喜欢')}
        >
          {liked ? (
            <LikeFilledIcon className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
          ) : (
            <LikeOutlineIcon className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
          )}
        </button>
      )}
      {isHost && (
        <button
          type="button"
          onClick={onTogglePlayMode}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90"
          style={{ color: 'var(--md-sys-color-on-surface)' }}
          title={t('{{label}}（点击{{next}}）', {
            label: t(PLAY_MODE_META[playMode].label),
            next: t(PLAY_MODE_META[playMode].next),
          })}
          aria-label={t('播放模式：{{label}}', {
            label: t(PLAY_MODE_META[playMode].label),
          })}
        >
          <PlayModeIcon
            mode={playMode}
            className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]"
          />
        </button>
      )}
      {/* 歌词/评论切换 */}
      {canComment && (
        <button
          type="button"
          onClick={onToggleCommentPanel}
          className="relative flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90"
          style={{ color: 'var(--md-sys-color-on-surface)' }}
          title={rightPanelMode === 1 ? t('查看歌词') : t('查看评论')}
          aria-label={t('切换歌词/评论区')}
        >
          <svg
            viewBox="0 0 24 24"
            className="h-full w-full overflow-visible"
            aria-hidden="true"
          >
            <path
              d="M6.4 5.5h8.3a2.8 2.8 0 0 1 2.8 2.8v5a2.8 2.8 0 0 1-2.8 2.8H9.3l-3.8 3v-3h-.3a2.8 2.8 0 0 1-2.8-2.8v-5a2.8 2.8 0 0 1 2.8-2.8h1.2z"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <line
              x1="7.2"
              y1="9.9"
              x2="13.3"
              y2="9.9"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
            />
            <line
              x1="7.2"
              y1="12.6"
              x2="11.4"
              y2="12.6"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
            />
            {/* 评论数徽章 */}
            {commentBadge !== '0' && (
              <>
                <rect
                  x={24 - badgeWidth(commentBadge)}
                  y={0.7}
                  width={badgeWidth(commentBadge)}
                  height={9.2}
                  rx={4.6}
                  fill="var(--md-sys-color-on-surface)"
                  opacity={0.96}
                />
                <text
                  x={24 - badgeWidth(commentBadge) / 2}
                  y={5.35}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  fill="var(--lt-tone-inverse, var(--md-sys-color-surface))"
                  fontSize={6.8}
                  fontWeight={700}
                >
                  {commentBadge}
                </text>
              </>
            )}
          </svg>
        </button>
      )}
      {/* 添加视频 */}
      {songId != null && songId > 0 && (
        <button
          type="button"
          onClick={onAddMusicVideo}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
          title={t('添加视频')}
          aria-label={t('添加视频')}
        >
          <Film className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
      )}
      {/* B站 原视频：新标签页打开并带 ?t= 续看进度 */}
      {getBiliSourceUrl() && (
        <button
          type="button"
          onClick={() =>
            window.open(getBiliSourceUrl(), '_blank', 'noopener,noreferrer')
          }
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
          title={t('在哔哩哔哩打开原视频')}
          aria-label={t('在哔哩哔哩打开原视频')}
        >
          <ExternalLink className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
      )}
      {/* 弹幕开关：与设置弹窗共用状态，样式仍在设置里调整 */}
      {isBiliSong && (
        <button
          type="button"
          onClick={onToggleDanmaku}
          className={cn(
            'flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90',
            !biliDanmakuEnabled && 'opacity-50'
          )}
          style={{
            color: biliDanmakuEnabled
              ? 'var(--md-sys-color-on-surface)'
              : 'var(--md-sys-color-on-surface-variant)',
          }}
          title={biliDanmakuEnabled ? t('关闭弹幕') : t('开启弹幕')}
          aria-label={t('切换弹幕显示')}
          aria-pressed={biliDanmakuEnabled}
        >
          <DanmakuTvIcon
            checked={biliDanmakuEnabled}
            className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]"
          />
        </button>
      )}
      {/* 在网易云搜索这首歌 */}
      {isBiliSong && (
        <button
          type="button"
          onClick={onOpenNcmSearch}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
          title={t('在网易云搜索这首歌')}
          aria-label={t('在网易云搜索这首歌')}
        >
          <Search className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
      )}
      {/* 一键收藏到红心收藏夹；实心表示本会话已收藏 */}
      {biliBvid != null && (
        <button
          type="button"
          onClick={() => void onBiliCollect()}
          disabled={biliCollecting}
          className={cn(
            'flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90',
            biliCollecting && 'animate-pulse'
          )}
          style={{
            color: biliCollected
              ? 'var(--md-sys-color-error)'
              : 'var(--md-sys-color-on-surface)',
          }}
          title={
            biliCollected
              ? t('已收藏到「{{value}}」收藏夹；点击取消收藏', {
                  value: biliCollectedMark?.folder ?? biliLikeFavTitle,
                })
              : t('一键收藏到「{{biliLikeFavTitle}}」收藏夹', {
                  biliLikeFavTitle,
                })
          }
          aria-label={t('收藏到收藏夹')}
        >
          <Heart
            className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]"
            fill={biliCollected ? 'currentColor' : 'none'}
          />
        </button>
      )}
      {/* 打开收藏夹选择弹窗 */}
      {biliBvid != null && (
        <button
          type="button"
          onPointerEnter={() => void prefetchBiliFavFolders()}
          onClick={onOpenBiliFavModal}
          className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
          title={t('添加到收藏夹')}
          aria-label={t('添加到收藏夹')}
        >
          <FolderPlus className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
      )}
      {/* 播放队列 */}
      <div className="relative">
        <button
          type="button"
          onClick={onToggleQueuePopup}
          className={cn(
            'flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center transition-opacity hover:opacity-70 active:scale-90',
            queuePopupOpen
              ? 'text-[var(--md-sys-color-primary)]'
              : 'text-[var(--md-sys-color-on-surface)]'
          )}
          title={queuePopupOpen ? t('收起播放队列') : t('播放队列')}
          aria-label={t('切换播放队列')}
          aria-expanded={queuePopupOpen}
        >
          <ListMusic className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        </button>
        {!isPortraitMobile && queuePopupOpen && (
          <MusicQueuePopup
            socket={socket}
            roomId={roomId}
            isHost={isHost}
            canManage={canManage}
            // 限高滚动会裁剪侧挂弹窗，改走 fixed sheet
            placement={queuePlacement}
          />
        )}
      </div>
      {/* 快捷设置 */}
      <button
        type="button"
        onClick={onOpenSettings}
        className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
        title={t('设置')}
        aria-label={t('打开设置')}
      >
        <Settings className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
      </button>
      {/* 播放卡/歌词面板深浅色切换；工具栏随主题翻转，不走 uiTone */}
      <button
        type="button"
        onClick={onToggleUiTone}
        className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
        title={
          uiTone === 'light'
            ? t('播放卡/歌词面板：浅色（点击切换为深色）')
            : t('播放卡/歌词面板：深色（点击切换为浅色）')
        }
        aria-label={t('切换播放页 UI 深浅色')}
      >
        <Contrast className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
      </button>
      {/* 全屏切换 */}
      <button
        type="button"
        onClick={onToggleFullscreen}
        className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
        title={isFullscreen ? t('退出全屏') : t('全屏')}
        aria-label={isFullscreen ? t('退出全屏') : t('进入全屏')}
      >
        {isFullscreen ? (
          <Minimize className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        ) : (
          <Maximize className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
        )}
      </button>
      <button
        type="button"
        onClick={onClose}
        className="flex h-[max(2.5vh,20px)] w-[max(2.5vh,20px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
        title={t('收起播放器')}
        aria-label={t('收起播放器')}
      >
        <ChevronDown className="h-[max(2.5vh,20px)] w-[max(2.5vh,20px)]" />
      </button>
    </div>
  )
}
