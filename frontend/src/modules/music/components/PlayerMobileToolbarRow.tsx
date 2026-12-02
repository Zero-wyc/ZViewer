/**
 * 手机竖屏水平工具栏：桌面竖排按钮在竖屏会出屏，改为卡片下方横排
 * 按钮 32px 触屏尺寸
 */
import type { Socket } from 'socket.io-client'
import {
  AlignLeft,
  Contrast,
  ExternalLink,
  Film,
  ListMusic,
  Maximize,
  Minimize,
  MonitorPlay,
  MessageCircle,
  Settings,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { IconButton } from '@/components/ui/IconButton'
import { MusicQueuePopup } from './MusicQueuePopup'
import {
  LikeFilledIcon,
  LikeOutlineIcon,
  PlayModeIcon,
  RomanLyricIcon,
  TransLyricIcon,
} from './PlayerControlIcons'
import { TOOLBAR_TONE_VARS, type PlayerUiTone } from '../utils/playerTone'
import { PLAY_MODE_META } from '../constants'
import type { PlayMode } from '../types'
import { t } from '@/i18n'

export interface PlayerMobileToolbarRowProps {
  /** 工具行色调（跟随主题深浅，不跟播放页 UI 开关） */
  toolbarTone: PlayerUiTone

  mobileLyricViewActive: boolean
  onToggleMobileLyricView: () => void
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

  queuePopupOpen: boolean
  onToggleQueuePopup: () => void
  socket: Socket | null
  roomId: string
  /** 队列管理权限（父级已按 canManage ?? isHost 归一） */
  canManage: boolean

  onOpenSettings: () => void
  uiTone: PlayerUiTone
  onToggleUiTone: () => void
  isFullscreen: boolean
  onToggleFullscreen: () => void
}

export function PlayerMobileToolbarRow({
  toolbarTone,
  mobileLyricViewActive,
  onToggleMobileLyricView,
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
  queuePopupOpen,
  onToggleQueuePopup,
  socket,
  roomId,
  canManage,
  onOpenSettings,
  uiTone,
  onToggleUiTone,
  isFullscreen,
  onToggleFullscreen,
}: PlayerMobileToolbarRowProps) {
  return (
    <div
      className={cn(
        'lt-icon-outline relative z-[10] flex shrink-0 flex-wrap items-center justify-center gap-1'
      )}
      style={{
        color: 'var(--md-sys-color-on-surface)',
        // 色调跟随主题深浅，不跟播放页 UI 开关
        ...TOOLBAR_TONE_VARS[toolbarTone],
      }}
    >
      {/* 歌词视图开关，高亮跟随开关态且有歌词 */}
      <IconButton
        size="lg"
        onClick={onToggleMobileLyricView}
        icon={<AlignLeft />}
        label={t('切换歌词显示')}
        tooltip={mobileLyricViewActive ? t('隐藏歌词') : t('显示歌词')}
        tone={mobileLyricViewActive ? 'default' : 'muted'}
        aria-pressed={mobileLyricViewActive}
      />
      {hasRomaLyric && (
        <IconButton
          size="lg"
          onClick={onToggleLyricRoma}
          icon={<RomanLyricIcon />}
          label={t('切换罗马音显示')}
          tooltip={lyricRoma ? t('隐藏罗马音') : t('显示罗马音')}
          tone={lyricRoma ? 'default' : 'muted'}
        />
      )}
      {hasTransLyric && (
        <IconButton
          size="lg"
          onClick={onToggleLyricTrans}
          icon={<TransLyricIcon />}
          label={t('切换翻译显示')}
          tooltip={lyricTrans ? t('隐藏翻译') : t('显示翻译')}
          tone={lyricTrans ? 'default' : 'muted'}
        />
      )}
      {/* 纯净模式 */}
      {bgVideoReady && (
        <IconButton
          size="lg"
          onClick={onEnterImmersive}
          icon={<MonitorPlay />}
          label={t('进入纯净模式')}
          tooltip={t('纯净模式：隐藏全部界面，仅显示背景视频')}
        />
      )}
      {canLike && (
        <IconButton
          size="lg"
          onClick={() => void onLike()}
          icon={liked ? <LikeFilledIcon /> : <LikeOutlineIcon />}
          label={liked ? t('取消喜欢') : t('喜欢')}
          tooltip={liked ? t('取消喜欢') : t('喜欢这首歌')}
          tone={liked ? 'danger' : 'default'}
        />
      )}
      {isHost && (
        <IconButton
          tone="strong"
          size="lg"
          onClick={onTogglePlayMode}
          icon={<PlayModeIcon mode={playMode} />}
          label={t('播放模式：{{label}}', {
            label: t(PLAY_MODE_META[playMode].label),
          })}
          tooltip={t('{{label}}（点击{{next}}）', {
            label: t(PLAY_MODE_META[playMode].label),
            next: t(PLAY_MODE_META[playMode].next),
          })}
        />
      )}
      {/* 歌词/评论切换：歌词视图收起时点击带出面板 */}
      {canComment && (
        <IconButton
          size="lg"
          onClick={onToggleCommentPanel}
          icon={<MessageCircle />}
          label={t('切换歌词/评论区')}
          tooltip={rightPanelMode === 1 ? t('查看歌词') : t('查看评论')}
          badge={commentBadge !== '0' ? commentBadge : undefined}
        />
      )}
      {/* 添加视频入口 */}
      {songId != null && songId > 0 && (
        <IconButton
          size="lg"
          onClick={onAddMusicVideo}
          icon={<Film />}
          label={t('添加视频')}
        />
      )}
      {/* 前往 B站 原视频 */}
      {getBiliSourceUrl() && (
        <IconButton
          size="lg"
          onClick={() =>
            window.open(getBiliSourceUrl(), '_blank', 'noopener,noreferrer')
          }
          icon={<ExternalLink />}
          label={t('在哔哩哔哩打开原视频')}
        />
      )}
      {/* 播放队列，展开态按钮高亮 */}
      <IconButton
        size="lg"
        onClick={onToggleQueuePopup}
        icon={<ListMusic />}
        label={t('切换播放队列')}
        tooltip={queuePopupOpen ? t('收起播放队列') : t('播放队列')}
        tone={queuePopupOpen ? 'primary' : 'default'}
        aria-expanded={queuePopupOpen}
      />
      {queuePopupOpen && (
        <MusicQueuePopup
          socket={socket}
          roomId={roomId}
          isHost={isHost}
          canManage={canManage}
          placement="sheet"
        />
      )}
      {/* 快捷设置 */}
      <IconButton
        size="lg"
        onClick={onOpenSettings}
        icon={<Settings />}
        label={t('打开设置')}
        tooltip={t('设置')}
      />
      {/* 播放页 UI 深浅色切换 */}
      <IconButton
        size="lg"
        onClick={onToggleUiTone}
        icon={<Contrast />}
        label={t('切换播放页 UI 深浅色')}
        tooltip={
          uiTone === 'light'
            ? t('播放卡/歌词面板：浅色（点击切换为深色）')
            : t('播放卡/歌词面板：深色（点击切换为浅色）')
        }
      />
      {/* 全屏切换，iOS 不支持时静默 */}
      <IconButton
        size="lg"
        onClick={onToggleFullscreen}
        icon={isFullscreen ? <Minimize /> : <Maximize />}
        label={isFullscreen ? t('退出全屏') : t('进入全屏')}
        tooltip={isFullscreen ? t('退出全屏') : t('全屏')}
      />
    </div>
  )
}
