/**
 * 播放卡玻璃内层：冰霜层常驻模糊，UI 图层随透明度淡出；卡底 tint 在 uiFade 图层外托住文字对比度。
 * 冰霜层与 tint 层 pointer-events-none，避免遮挡 UI 中的交互元素。
 * 尺寸用 max() 保底横屏矮窗口可读可点，滑条挂 touch-slider 禁触屏滚动。
 */
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react'
import { Music } from 'lucide-react'
import { cn } from '@/lib/utils'
import { OverflowMarquee } from './OverflowMarquee'
import { AudioVisualizer } from './AudioVisualizer'
import { PlayerProgressBar } from './PlayerProgressBar'
import {
  ControlNextIcon,
  ControlPauseIcon,
  ControlPlayIcon,
  ControlPrevIcon,
} from './PlayerControlIcons'
import { CARD_TINT, type PlayerUiTone } from '../utils/playerTone'
import { t } from '@/i18n'

export interface PlayerCardFaceProps {
  /** 播放页 UI 深浅色（卡底 tint 与文字同组切换） */
  uiTone: PlayerUiTone
  /** UI 整体透明度（设置 uiOpacity 换算，1 = 不透明；只作用于 UI 图层） */
  uiFade: number
  isPortraitMobile: boolean
  /** 横屏矮窗口：迷你三键收纳到歌手行尾，独立三键/音量区隐藏 */
  isLandscapeShort: boolean
  cover?: string
  coverAlt: string
  isBiliSong: boolean
  /** B站 歌封面显示形状（square = 居中裁剪正方形） */
  biliCoverShape: 'original' | 'square'
  songName: string
  artist: string
  /** 切歌黑块滑入（true = 黑块遮住歌名行） */
  songSwitching: boolean
  /** 双击歌名 → 添加当前歌到播放队列 */
  onSongNameDoubleClick: () => void
  onPrev: () => void
  onPlayPause: () => void
  onNext: () => void
  canControl: boolean
  isPlaying: boolean
  durationSec: number
  currentKey: string | null
  seekLock: { key: string | null; sec: number } | null
  /** 本地 seek（已挂等位锁） */
  onSeek: (time: number) => void
  /** 观众 seek 申请（本地只挂等位锁，实际跳转由房主端执行） */
  onRequestSeek: (time: number) => void
  audioVisualizer: boolean
  getAudio: () => HTMLAudioElement | null
  volume: number
  volumeDragging: boolean
  volumeTrackRef: RefObject<HTMLDivElement | null>
  onVolumePointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
}

export function PlayerCardFace({
  uiTone,
  uiFade,
  isPortraitMobile,
  isLandscapeShort,
  cover,
  coverAlt,
  isBiliSong,
  biliCoverShape,
  songName,
  artist,
  songSwitching,
  onSongNameDoubleClick,
  onPrev,
  onPlayPause,
  onNext,
  canControl,
  isPlaying,
  durationSec,
  currentKey,
  seekLock,
  onSeek,
  onRequestSeek,
  audioVisualizer,
  getAudio,
  volume,
  volumeDragging,
  volumeTrackRef,
  onVolumePointerDown,
}: PlayerCardFaceProps) {
  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden">
      <div
        aria-hidden="true"
        className="lt-blur-surface pointer-events-none absolute inset-0"
        style={{
          backdropFilter: 'blur(var(--lt-ui-blur, 12px))',
          WebkitBackdropFilter: 'blur(var(--lt-ui-blur, 12px))',
        }}
      />
      {/* tint 在 uiFade 图层外常驻，托住文字对比度 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          backgroundColor: isPortraitMobile
            ? CARD_TINT[uiTone].portrait
            : CARD_TINT[uiTone].desktop,
        }}
      />
      <div
        className="relative flex h-full w-full flex-col"
        style={uiFade < 1 ? { opacity: uiFade } : undefined}
      >
        {/* 封面限高，竖屏手机防吃掉控制区 */}
        <div className="relative shrink-0 p-[max(1.5vh,10px)]">
          <div
            className="relative overflow-hidden"
            style={{ boxShadow: '0 0 8px 0 rgba(0, 0, 0, 0.05)' }}
          >
            {cover ? (
              <img
                src={cover}
                alt={coverAlt}
                className={cn(
                  'block w-full object-cover',
                  // B站歌 + 正方形设置才裁剪；网易云封面本就是正方形
                  isBiliSong && biliCoverShape === 'square' && 'aspect-square'
                )}
                style={{
                  maxHeight: isPortraitMobile ? 'min(36dvh, 320px)' : '38vh',
                }}
              />
            ) : (
              <div
                className="flex aspect-square w-full items-center justify-center"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container-high)',
                }}
              >
                <Music
                  className="h-10 w-10 opacity-40"
                  style={{
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                />
              </div>
            )}
          </div>
          {/* 四角 L 形边框，max() 保底矮窗口可见 */}
          <span
            className="c-border-in-tl pointer-events-none absolute left-[max(1vh,5px)] top-[max(1vh,5px)] h-[max(4vh,20px)] w-[max(4vh,20px)] border-l-2 border-t-2"
            style={{ borderColor: 'var(--md-sys-color-on-surface)' }}
            aria-hidden="true"
          />
          <span
            className="c-border-in-tr pointer-events-none absolute right-[max(1vh,5px)] top-[max(1vh,5px)] h-[max(4vh,20px)] w-[max(4vh,20px)] border-r-2 border-t-2"
            style={{ borderColor: 'var(--md-sys-color-on-surface)' }}
            aria-hidden="true"
          />
          <span
            className="c-border-in-br pointer-events-none absolute bottom-[max(1vh,5px)] right-[max(1vh,5px)] h-[max(4vh,20px)] w-[max(4vh,20px)] border-b-2 border-r-2"
            style={{ borderColor: 'var(--md-sys-color-on-surface)' }}
            aria-hidden="true"
          />
          <span
            className="c-border-in-bl pointer-events-none absolute bottom-[max(1vh,5px)] left-[max(1vh,5px)] h-[max(4vh,20px)] w-[max(4vh,20px)] border-b-2 border-l-2"
            style={{ borderColor: 'var(--md-sys-color-on-surface)' }}
            aria-hidden="true"
          />
        </div>

        
        <div className="shrink-0 px-[max(1.5vh,10px)] pt-[max(1vh,6px)]">
          {/* 歌名行双击加入播放队列 */}
          <div
            className="relative min-w-0 overflow-hidden pb-[max(1.2vh,7px)]"
            onDoubleClick={onSongNameDoubleClick}
            title={t('双击添加到播放队列')}
          >
            <div className={cn('min-w-0', songSwitching && 'opacity-0')}>
              <OverflowMarquee
                text={songName}
                className="pl-[max(1.5vh,10px)] text-[max(2.4vh,15px)] font-bold leading-[max(2.9vh,20px)] text-[var(--md-sys-color-on-surface)]"
              />
            </div>
            {/* 切歌时黑块滑入遮住整行 */}
            <span
              aria-hidden="true"
              className="absolute left-0 top-0 h-[max(2.9vh,20px)] w-full transition-transform duration-300 ease-[cubic-bezier(0.4,0,0.12,1)]"
              style={{
                backgroundColor: 'var(--md-sys-color-on-surface)',
                transform: songSwitching
                  ? 'translateX(0)'
                  : 'translateX(calc(-100% + 5px))',
              }}
            />
          </div>
          {/* 横屏矮窗口把迷你三键收纳到歌手行尾 */}
          <div className="relative flex min-w-0 items-center">
            <span
              className="pointer-events-none absolute -left-[2px] top-[1px] block h-2 w-2 shrink-0"
              style={{ border: '0.5px solid rgb(105, 105, 105)' }}
              aria-hidden="true"
            >
              <span
                className="absolute left-1/2 top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2"
                style={{ backgroundColor: 'rgb(105, 105, 105)' }}
              />
            </span>
            <span className="ml-[10px] min-w-0 truncate text-[10px] text-[var(--md-sys-color-on-surface-variant)]">
              {artist || ' '}
            </span>
            {isLandscapeShort && (
              <div className="ml-auto flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  className="flex h-[max(3.6vh,28px)] w-[max(3.6vh,28px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
                  onClick={onPrev}
                  title={canControl ? t('上一首') : t('向房主申请切换上一首')}
                  aria-label={t('上一首')}
                >
                  <ControlPrevIcon className="h-[max(3.6vh,28px)] w-[max(3.6vh,28px)]" />
                </button>
                <button
                  type="button"
                  className="flex h-[max(3.6vh,28px)] w-[max(3.6vh,28px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
                  onClick={onPlayPause}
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
                    <ControlPauseIcon className="h-[max(3.6vh,28px)] w-[max(3.6vh,28px)]" />
                  ) : (
                    <ControlPlayIcon className="h-[max(3.6vh,28px)] w-[max(3.6vh,28px)]" />
                  )}
                </button>
                <button
                  type="button"
                  className="flex h-[max(3.6vh,28px)] w-[max(3.6vh,28px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
                  onClick={onNext}
                  title={canControl ? t('下一首') : t('向房主申请切换下一首')}
                  aria-label={t('下一首')}
                >
                  <ControlNextIcon className="h-[max(3.6vh,28px)] w-[max(3.6vh,28px)]" />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* 控制区：进度 / 三键 / 音量，vh 尺寸 max() 保底 */}
        <div className="flex min-h-0 flex-1 flex-col justify-between px-[max(1.5vh,10px)] pb-[max(1vh,6px)] pt-[max(1.5vh,10px)]">
          
          <div className="shrink-0">
            <PlayerProgressBar
              durationSec={durationSec}
              canControl={canControl}
              currentKey={currentKey}
              seekLock={seekLock}
              onSeek={onSeek}
              onRequestSeek={onRequestSeek}
            />

            {/* 音频可视化：captureStream 旁路 WebAudio analyser */}
            {audioVisualizer && (
              <div
                className="flex shrink-0 items-center justify-center pt-[max(0.6vh,4px)]"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
              >
                <AudioVisualizer getAudio={getAudio} playing={isPlaying} />
              </div>
            )}
          </div>

          {/* 横屏矮窗口隐藏独立三键，已收纳到歌手行 */}
          {!isLandscapeShort && (
            <div className="flex shrink-0 items-center justify-evenly">
              <button
                type="button"
                className="flex h-[max(5vh,36px)] w-[max(5vh,36px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
                onClick={onPrev}
                title={canControl ? t('上一首') : t('向房主申请切换上一首')}
                aria-label={t('上一首')}
              >
                <ControlPrevIcon className="h-[max(5vh,36px)] w-[max(5vh,36px)]" />
              </button>
              <button
                type="button"
                className="flex h-[max(5vh,36px)] w-[max(5vh,36px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
                onClick={onPlayPause}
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
                  <ControlPauseIcon className="h-[max(5vh,36px)] w-[max(5vh,36px)]" />
                ) : (
                  <ControlPlayIcon className="h-[max(5vh,36px)] w-[max(5vh,36px)]" />
                )}
              </button>
              <button
                type="button"
                className="flex h-[max(5vh,36px)] w-[max(5vh,36px)] items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
                onClick={onNext}
                title={canControl ? t('下一首') : t('向房主申请切换下一首')}
                aria-label={t('下一首')}
              >
                <ControlNextIcon className="h-[max(5vh,36px)] w-[max(5vh,36px)]" />
              </button>
            </div>
          )}

          {/* 横屏矮窗口隐藏软件音量，手机端保留 */}
          {!isLandscapeShort && (
            <div className="shrink-0">
              <div
                ref={volumeTrackRef}
                role="slider"
                aria-label={t('音量')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(volume * 100)}
                className="touch-slider lt-slider-hairline relative h-[max(1.3vh,6px)] cursor-pointer"
                onPointerDown={onVolumePointerDown}
              >
                <div
                  className="absolute left-0 top-0 h-full"
                  style={{
                    width: `${volume * 100}%`,
                    backgroundColor: 'var(--md-sys-color-on-surface)',
                    transition: volumeDragging ? 'none' : 'width 0.3s ease',
                  }}
                />
              </div>
              <div className="mt-[max(1vh,6px)] flex items-center justify-between text-[max(1.5vh,11px)] font-bold text-[var(--md-sys-color-on-surface)]">
                <span className="tracking-widest">VOLUME</span>
                <span className="tabular-nums">{Math.round(volume * 100)}</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
