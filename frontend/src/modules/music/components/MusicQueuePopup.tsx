/** 房间队列弹窗：按当前播放来源分 B站 与网易云两源，切歌与删除走房间同步 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Crosshair, X, Trash2, Loader2, Sparkles } from 'lucide-react'
import type { Socket } from 'socket.io-client'
import { message } from '@/components/ui/message'
import { EmptyState } from '@/components/ui/EmptyState'
import { useMusicStore, musicItemKey } from '../store'
import { useMusicPlayer } from '../hooks/useMusicPlayer'
import { EqBars } from './SongRow'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

/** 黑底皮肤：容器级覆盖 MD3 令牌，弹窗内文字与高亮整体反白 */
const QUEUE_DARK_TOKENS = {
  '--md-sys-color-on-surface': '#ececf0',
  '--md-sys-color-on-surface-variant': '#c6c6ce',
  '--md-sys-color-primary': '#ffffff',
} as React.CSSProperties

export interface MusicQueuePopupProps {
  socket: Socket | null
  roomId?: string
  isHost: boolean
  canManage: boolean
  placement?: 'top' | 'side' | 'sheet'
}

export function MusicQueuePopup({
  socket,
  roomId,
  canManage,
  placement = 'top',
}: MusicQueuePopupProps) {
  const queue = useMusicStore((s) => s.queue)
  const biliRecommendedKeys = useMusicStore((s) => s.biliRecommendedKeys)
  const currentKey = useMusicStore((s) => s.currentKey)
  const isPlaying = useMusicStore((s) => s.isPlaying)
  const setQueuePopupOpen = useMusicStore((s) => s.setQueuePopupOpen)
  const darkGlass = placement !== 'top'
  const { playSong, canControl, requestControl, addBiliRecommendations } =
    useMusicPlayer()

  const [recLoading, setRecLoading] = useState(false)

  const isBiliView = currentKey?.startsWith('bili:') ?? false
  // 两源视图均取房间队列：B站 只留 B站 条目，网易云去掉 B站 条目
  const list = useMemo(
    () =>
      isBiliView
        ? queue.filter((it) => it.biliBvid)
        : queue.filter((it) => !it.biliBvid),
    [isBiliView, queue]
  )

  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (currentKey == null) return
    const idx = list.findIndex((item) => musicItemKey(item) === currentKey)
    if (idx < 0) return
    listRef.current?.scrollTo({
      top: Math.max(0, idx * 37 - 80),
      behavior: 'smooth',
    })
  }, [list, currentKey])

  /** 有控制权直接切歌，否则走 playItem 申请 */
  const handlePlay = (item: (typeof list)[number]) => {
    if (musicItemKey(item) === currentKey) return
    if (canControl) {
      playSong(item)
      return
    }
    requestControl('playItem', undefined, {
      songId: item.songId,
      name: item.name,
      artist: item.artist,
      album: item.album,
      cover: item.cover,
      durationMs: item.durationMs,
      vip: item.vip,
      biliBvid: item.biliBvid,
      biliCid: item.biliCid,
    })
  }

  // 删除走房间 queue-remove
  const handleRemove = (itemId: number) => {
    if (!canManage) {
      message.info(t('只有房主或房管可以删除歌曲'))
      return
    }
    if (!socket || !roomId) {
      message.error(t('未连接房间'))
      return
    }
    socket.emit(
      'music:queue-remove',
      { roomId, id: itemId },
      (response: { success?: boolean; message?: string }) => {
        if (response && response.success === false) {
          message.error(response.message || t('删除歌曲失败'))
        }
      }
    )
  }

  // 清空走房间 queue-clear
  const handleClear = () => {
    if (!socket || !roomId) {
      message.error(t('未连接房间'))
      return
    }
    socket.emit(
      'music:queue-clear',
      { roomId },
      (response: { success?: boolean; message?: string }) => {
        if (response && response.success === false) {
          message.error(response.message || t('清空队列失败'))
        }
      }
    )
  }

  return (
    <div
      className={cn(
        'zen-stagger-fade-up absolute z-50 flex h-96 w-80 flex-col overflow-hidden rounded-[var(--md-sys-shape-corner)]',
        darkGlass
          ? 'shadow-[0_24px_80px_rgba(0,0,0,0.6)]'
          : 'music-glass-text glass-card shadow-lg',
        placement === 'top'
          ? 'bottom-[calc(100%+8px)] right-2 max-h-[calc(100dvh-8rem-env(safe-area-inset-bottom))]'
          : placement === 'side'
            ? // 动画接管 transform，居中用 top+负 margin 而非 translate
              'top-1/2 left-[calc(100%+14px)] mt-[-12rem]'
            : // overlay 带 transform，fixed 相对覆盖层定位
              'fixed inset-x-0 bottom-[calc(88px+env(safe-area-inset-bottom))] mx-auto h-[min(24rem,55dvh)]'
      )}
      style={
        darkGlass
          ? ({
              
              backgroundColor: 'rgba(8, 8, 8, 0.72)',
              backdropFilter: 'blur(28px)',
              WebkitBackdropFilter: 'blur(28px)',
              border: '0.5px solid rgba(255, 255, 255, 0.12)',
              ...QUEUE_DARK_TOKENS,
            } as React.CSSProperties)
          : undefined
      }
    >
      
      <div className="flex shrink-0 items-center justify-between pl-4 pr-3 pt-3">
        <div className="flex items-baseline gap-1.5">
          <span className="text-base font-semibold text-[var(--md-sys-color-on-surface)]">
            {t('当前播放')}
          </span>
          <span className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
            ({list.length})
          </span>
          
          <span
            className="ml-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold"
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent)',
              color: 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            {isBiliView ? t('哔哩哔哩') : t('网易云')}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {/* B站 推荐取前 3 条插到当前曲目之后 */}
          {isBiliView && roomId && socket && (
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center text-[var(--md-sys-color-on-surface-variant)] transition-opacity hover:opacity-70 active:scale-90 disabled:opacity-40"
              disabled={recLoading}
              onClick={() => {
                setRecLoading(true)
                void addBiliRecommendations(canManage).finally(() =>
                  setRecLoading(false)
                )
              }}
              title={t('自动推荐：根据当前视频加入 B站 相关推荐前 3 首')}
              aria-label={t('自动推荐')}
            >
              {recLoading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
            </button>
          )}
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center text-[var(--md-sys-color-on-surface-variant)] transition-opacity hover:opacity-70 active:scale-90 disabled:opacity-40"
            disabled={list.length === 0}
            onClick={handleClear}
            title={isBiliView ? t('清空B站播放列表') : t('清空队列')}
            aria-label={isBiliView ? t('清空B站播放列表') : t('清空队列')}
          >
            <Trash2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center text-[var(--md-sys-color-on-surface-variant)] transition-opacity hover:opacity-70 active:scale-90"
            onClick={() => {
              const idx = list.findIndex(
                (item) => musicItemKey(item) === currentKey
              )
              if (idx >= 0) {
                listRef.current?.scrollTo({
                  top: Math.max(0, idx * 37 - 80),
                  behavior: 'smooth',
                })
              }
            }}
            title={t('定位到当前播放')}
            aria-label={t('定位到当前播放')}
          >
            <Crosshair className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center text-[var(--md-sys-color-on-surface-variant)] transition-opacity hover:opacity-70 active:scale-90"
            onClick={() => setQueuePopupOpen(false)}
            title={t('关闭')}
            aria-label={t('关闭队列弹窗')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
      
      <div
        className="mx-4 my-2 h-px shrink-0"
        style={{
          backgroundColor:
            'color-mix(in srgb, var(--md-sys-color-on-surface) 60%, transparent)',
        }}
      />

      
      <div
        ref={listRef}
        className="zen-scroll min-h-0 flex-1 overflow-y-auto pb-2"
      >
        {list.length === 0 ? (
          <EmptyState
            icon={<ListMusicIcon />}
            text={
              isBiliView
                ? t('B站播放列表为空，去哔哩哔哩页点播视频')
                : t('队列为空，去搜索添加歌曲')
            }
            variant="centered"
          />
        ) : (
          list.map((item) => {
            const itemKey = musicItemKey(item)
            const active = itemKey === currentKey
            return (
              <div
                key={itemKey}
                className={cn(
                  'group flex h-[37px] shrink-0 cursor-pointer items-center justify-between px-3 pl-4 transition-colors duration-200',
                  'hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_5%,transparent)]',
                  active &&
                    'bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_5%,transparent)]'
                )}
                onClick={() => handlePlay(item)}
                title={
                  active
                    ? t('正在播放')
                    : isBiliView || canControl
                      ? t('点击播放')
                      : undefined
                }
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  
                  {active && (
                    <span className="flex w-3.5 shrink-0 items-center justify-center text-[var(--md-sys-color-primary)]">
                      <EqBars paused={!isPlaying} />
                    </span>
                  )}
                  <span
                    className={cn(
                      'min-w-0 truncate text-sm',
                      active
                        ? 'text-[var(--md-sys-color-primary)]'
                        : 'text-[var(--md-sys-color-on-surface)]'
                    )}
                  >
                    {item.name}
                  </span>
                  
                  {(item.recommended ||
                    biliRecommendedKeys.includes(itemKey)) && (
                    <span
                      className="shrink-0 rounded-full px-1 py-px text-[10px] font-bold"
                      style={{
                        color: 'var(--md-sys-color-primary)',
                        backgroundColor:
                          'color-mix(in srgb, var(--md-sys-color-primary) 12%, transparent)',
                      }}
                      title={t('由 B站 相关推荐自动加入')}
                    >
                      {t('推荐')}
                    </span>
                  )}
                  <span className="shrink-0 text-xs text-[var(--md-sys-color-on-surface-variant)]">
                    {' - '}
                  </span>
                  <span className="min-w-0 truncate text-xs text-[var(--md-sys-color-on-surface-variant)]">
                    {item.artist}
                  </span>
                </div>
                
                {canManage && (
                  <button
                    type="button"
                    className="flex h-6 w-6 shrink-0 items-center justify-center text-[var(--md-sys-color-on-surface-variant)] opacity-0 transition-opacity hover:opacity-100 group-hover:opacity-70"
                    onClick={(e) => {
                      e.stopPropagation()
                      handleRemove(item.id)
                    }}
                    title={t('从队列删除')}
                    aria-label={t('从队列删除')}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

function ListMusicIcon() {
  return (
    <svg
      className="h-6 w-6 opacity-40"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
      aria-hidden="true"
    >
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="15" y2="12" />
      <path d="M3 18h8" />
      <circle cx="18" cy="16" r="3" />
      <path d="M21 16V5" />
    </svg>
  )
}
