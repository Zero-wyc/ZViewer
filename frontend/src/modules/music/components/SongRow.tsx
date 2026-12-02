import { getApiUrl } from '@/lib/api'
import { musicCoverUrl } from '../utils/neteaseImage'
/**
 * 歌曲列表行：负责序号列三态（序号 / 播放按钮 / EQ）与封面、歌名、歌手、时长的排版，
 * 交互由调用方通过 props 注入；行内按钮的 dblclick 不冒泡
 */
import { useState, type ReactNode } from 'react'
import { Play } from 'lucide-react'
import { useIsTouch } from '@/hooks/useMediaQuery'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

/** EQ 频谱动画：4 根竖条，颜色由父级 currentColor 决定 */
export function EqBars({ paused }: { paused?: boolean }) {
  return (
    <span
      className={cn(
        'flex h-[14px] items-end justify-between gap-[2px]',
        paused && 'zen-eq-paused'
      )}
      aria-hidden="true"
    >
      <span className="zen-eq-bar" />
      <span className="zen-eq-bar" />
      <span className="zen-eq-bar" />
      <span className="zen-eq-bar" />
    </span>
  )
}

export interface SongRowProps {
  /** 从 1 开始的序号 */
  index: number
  name: string
  artist: string
  /** 封面 URL，网易云 CDN 按 80x80 裁剪 */
  cover?: string
  duration: string
  vip?: boolean
  active?: boolean
  playing?: boolean
  disabled?: boolean
  /** 不传时 hover 仍显示序号 */
  onPlayNow?: () => void
  /** 队列模式房主切歌 */
  onRowClick?: () => void
  /** 双击添加到队列 */
  onRowDoubleClick?: () => void
  rowTitle?: string
  /** canManage 时传入，行 hover 淡入 */
  actions?: ReactNode
}

/** 序号列三态切换的过渡时长 */
const STATE_TRANSITION = 'transition-opacity duration-100 ease-in-out'

/** 网易云 CDN 封面：https 化并按 80x80 裁剪 */
function coverThumb(url: string): string {
  return musicCoverUrl(url, 80, getApiUrl())
}

export function SongRow({
  index,
  name,
  artist,
  cover,
  duration,
  vip,
  active,
  playing,
  disabled,
  onPlayNow,
  onRowClick,
  onRowDoubleClick,
  rowTitle,
  actions,
}: SongRowProps) {
  // hover 驱动序号列三态切换
  const [hovered, setHovered] = useState(false)
  // 触屏无 hover，播放按钮常显
  const isTouch = useIsTouch()
  const touchPlay = isTouch && onPlayNow != null

  // 序号列三态互斥：触屏或 hover 显示播放按钮，当前行显示 EQ，其余显示序号
  const showIndex = !hovered && !active && !touchPlay
  const showPlayBtn = (hovered || (touchPlay && !active)) && onPlayNow != null
  const showEq = !hovered && active

  return (
    <div
      className={cn(
        'group flex shrink-0 items-center justify-between px-2 transition-colors duration-200',
        cover ? 'h-[56px]' : 'h-[42px]',
        'hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_5%,transparent)]',
        active &&
          'bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_5%,transparent)]',
        disabled && 'opacity-70',
        onRowClick && 'cursor-pointer'
      )}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={onRowClick}
      onDoubleClick={onRowDoubleClick}
      title={rowTitle}
    >
      {/* 左区：序号列与歌名 */}
      <div className="flex w-[55%] min-w-0 flex-none items-center">
        {/* 序号列：三态叠放 */}
        <div className="relative h-[22px] w-[26px] shrink-0">
          {/* 默认序号 */}
          <span
            className={cn(
              'absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-base tabular-nums text-[var(--md-sys-color-on-surface-variant)]',
              STATE_TRANSITION,
              showIndex ? 'opacity-100' : 'opacity-0'
            )}
          >
            {index}
          </span>
          {/* hover 播放按钮 */}
          {onPlayNow != null && (
            <button
              type="button"
              className={cn(
                'absolute left-1/2 top-1/2 flex h-[22px] w-[22px] -translate-x-1/2 -translate-y-1/2 items-center justify-center text-[var(--md-sys-color-on-surface)] transition-opacity duration-150 hover:opacity-70 active:scale-90',
                showPlayBtn
                  ? 'pointer-events-auto opacity-100'
                  : 'pointer-events-none opacity-0'
              )}
              onClick={(e) => {
                e.stopPropagation()
                onPlayNow()
              }}
              // 不冒泡到行的双击加队列
              onDoubleClick={(e) => e.stopPropagation()}
              aria-label={t('立即播放')}
              title={t('立即播放')}
            >
              <Play className="h-[18px] w-[18px]" />
            </button>
          )}
          {/* 当前行 EQ */}
          {active && (
            <span
              className={cn(
                'absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center text-[var(--md-sys-color-primary)]',
                STATE_TRANSITION,
                showEq ? 'opacity-100' : 'opacity-0'
              )}
            >
              <EqBars paused={!playing} />
            </span>
          )}
        </div>
        {/* 封面缩略图 */}
        {cover ? (
          <img
            src={coverThumb(cover)}
            alt=""
            aria-hidden="true"
            loading="lazy"
            decoding="async"
            draggable={false}
            className="ml-[14px] h-10 w-10 shrink-0 rounded bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)] object-cover"
          />
        ) : null}
        {/* 歌名与 VIP 标签 */}
        <span
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1',
            cover ? 'ml-3' : 'ml-[14px]'
          )}
        >
          <span
            className={cn(
              'min-w-0 truncate text-base font-medium text-[var(--md-sys-color-on-surface)]',
              active && 'text-[var(--md-sys-color-primary)]'
            )}
          >
            {name}
          </span>
          {vip && (
            <span
              className="shrink-0 border-[0.5px] px-[2px] text-[8px] leading-none"
              style={{
                borderColor: 'currentColor',
                color: 'var(--md-sys-color-tertiary)',
              }}
            >
              VIP
            </span>
          )}
        </span>
      </div>

      {/* 右区：歌手与时长 */}
      <div className="flex min-w-0 flex-1 items-center">
        <span className="min-w-0 flex-1 truncate text-base text-[var(--md-sys-color-on-surface-variant)]">
          {artist}
        </span>
        <span className="ml-2 w-[30%] shrink-0 text-right text-base tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
          {duration}
        </span>
      </div>

      {/* 行尾操作组 */}
      {actions && (
        <div
          className={cn(
            'ml-1 flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150',
            'group-hover:opacity-100',
            hovered && 'opacity-100'
          )}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {actions}
        </div>
      )}
    </div>
  )
}
