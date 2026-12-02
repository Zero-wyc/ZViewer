/**
 * 歌词面板外壳：flex-1 占满播放卡工具栏专列之外的宽度，手机竖屏改为单列下段
 * 容器只能用 visibility 隐藏，opacity/transform 会使其成为 Backdrop Root，冰霜层采样不到面板外背景
 * 冰霜层先淡入、UI 图层延迟 0.25s 跟上；原词关闭时不渲染任何歌词行
 */
import { cn } from '@/lib/utils'
import type { LyricLine } from '../utils/lrc'
import { PlayerLyricPanel } from './PlayerLyricPanel'
import { SongCommentsPanel } from './SongCommentsPanel'
import { BiliCommentsPanel } from './BiliCommentsPanel'
import { LYRIC_PANEL_TONE_VARS, type PlayerUiTone } from '../utils/playerTone'

export interface PlayerLyricPanelShellProps {
  /** 手机竖屏：单列下段 w-full flex-1；桌面/横屏：h-full flex-1 */
  isPortraitMobile: boolean
  /** 歌词就绪闸门（false 时整面板 visibility hidden，防半展开空壳） */
  lyricRevealed: boolean
  /** 播放页 UI 深浅色（容器级覆盖歌词文字与面板底色令牌） */
  uiTone: PlayerUiTone
  /** UI 整体透明度（只作用于 UI 图层，冰霜层不参与） */
  uiFade: number
  /** 0 歌词 / 1 评论区 */
  rightPanelMode: 0 | 1
  /** B站 评论区目标（null = 网易云条目走 SongCommentsPanel） */
  currentBiliBvid: string | null
  lyricOriginal: boolean
  lyricRoma: boolean
  showTranslation: boolean
  lines: LyricLine[]
  activeIndex: number
  emptyMode: 'none' | 'pure' | null
  lyricSize: number
  tlyricSize: number
  rlyricSize: number
  interludeThresholdSec: number
  lyricBlur: boolean
  lyricBlurPx: number
  /** 当前行高亮遮罩不透明度（0-100 百分数，组件内换算 0-1） */
  lyricMaskOpacityPct: number
  lyricMaskBlur: number
  onSeek: (time: number) => void
  onUpdateLineOffset: (line: LyricLine, deltaSec: number) => void
  qualityLabel: string
}

export function PlayerLyricPanelShell({
  isPortraitMobile,
  lyricRevealed,
  uiTone,
  uiFade,
  rightPanelMode,
  currentBiliBvid,
  lyricOriginal,
  lyricRoma,
  showTranslation,
  lines,
  activeIndex,
  emptyMode,
  lyricSize,
  tlyricSize,
  rlyricSize,
  interludeThresholdSec,
  lyricBlur,
  lyricBlurPx,
  lyricMaskOpacityPct,
  lyricMaskBlur,
  onSeek,
  onUpdateLineOffset,
  qualityLabel,
}: PlayerLyricPanelShellProps) {
  return (
    <div
      className={cn(
        'relative flex min-h-0 min-w-0 flex-col overflow-hidden',
        isPortraitMobile ? 'w-full flex-1' : 'h-full flex-1'
      )}
      // visibility 而非 opacity/transform：后者会让容器成为 Backdrop Root，冰霜层采样不到面板外背景
      style={{
        visibility: lyricRevealed ? 'visible' : 'hidden',
        // 容器级覆盖文字与底色令牌；与 visibility 同层，不影响闸门
        ...LYRIC_PANEL_TONE_VARS[uiTone],
      }}
    >
      {/* 冰霜层：常驻毛玻璃，不随 UI 透明度淡出；就绪后先淡入，内容延迟 0.25s 跟上 */}
      <div
        aria-hidden="true"
        className="lt-blur-surface lt-lyric-panel-in pointer-events-none absolute inset-0"
        style={{
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
        }}
      />
      {/* UI 图层：歌词/评论区整体淡出；动画挂本层，避免容器成为 Backdrop Root */}
      <div
        className="lt-lyric-content-in relative flex min-h-0 min-w-0 flex-col"
        style={uiFade < 1 ? { opacity: uiFade } : undefined}
      >
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-surface) 45%, transparent)',
          }}
        />
        {rightPanelMode === 1 ? (
          currentBiliBvid != null ? (
            <BiliCommentsPanel bvid={currentBiliBvid} />
          ) : (
            <SongCommentsPanel />
          )
        ) : lyricOriginal ? (
          <PlayerLyricPanel
            lines={lines}
            activeIndex={activeIndex}
            emptyMode={emptyMode}
            revealed={lyricRevealed}
            showTranslation={showTranslation}
            showOriginal={lyricOriginal}
            showRoman={lyricRoma}
            lyricSize={lyricSize}
            tlyricSize={tlyricSize}
            rlyricSize={rlyricSize}
            interludeThresholdSec={interludeThresholdSec}
            lyricBlur={lyricBlur}
            lyricBlurPx={lyricBlurPx}
            lyricMaskOpacity={lyricMaskOpacityPct / 100}
            lyricMaskBlur={lyricMaskBlur}
            onSeek={onSeek}
            onUpdateLineOffset={onUpdateLineOffset}
            qualityLabel={qualityLabel}
          />
        ) : (
          /* 原词关闭时不渲染任何歌词行，否则翻译/罗马音与高亮条会残留 */
          <div className="flex-1" aria-hidden="true" />
        )}
      </div>
    </div>
  )
}
