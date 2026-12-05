/**
 * Twitch 频道搜索弹窗：搜频道/主播，选中后回填链接。
 *
 * 两条路径：
 * - 直播中 → 直接回填频道链接（https://www.twitch.tv/<login>）；
 * - 未开播 / 想看历史 → 二级页列出往期直播，选一条回填录播链接
 *   （https://www.twitch.tv/videos/<id>）。
 *
 * 与 BiliSearchModal 同一套交互（搜索区 + 二级选择页 + 返回）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, History, Loader2, Search, SearchX } from 'lucide-react'
import { FullscreenOverlay } from '@/components/ui/FullscreenOverlay'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Text } from '@/components/ui/Typography'
import { message } from '@/components/ui/message'
import { listTwitchVODs, searchTwitchChannels } from '@/modules/twitch/api'
import { twitchVodUrl } from '@/modules/twitch/live'
import type { TwitchChannelSummary, TwitchVOD } from '@/modules/twitch/types'
import { formatDuration } from '@/lib/utils'
import { formatCountShort } from '@/lib/format'
import { t } from '@/i18n'

interface TwitchSearchModalProps {
  open: boolean
  onClose: () => void
  /** 选中频道或往期直播（参数为回填到添加面板的链接） */
  onSelect: (url: string) => void
}

/** 头像兜底：取名字首字母，避免空图占位 */
function initials(name: string): string {
  return (name || '?').trim().slice(0, 1).toUpperCase()
}

export function TwitchSearchModal({
  open,
  onClose,
  onSelect,
}: TwitchSearchModalProps) {
  const [keyword, setKeyword] = useState('')
  const [channels, setChannels] = useState<TwitchChannelSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  /** 防止快速重搜时旧响应覆盖新结果 */
  const requestSeqRef = useRef(0)

  // 二级页：某频道的往期直播
  const [vodChannel, setVodChannel] = useState<TwitchChannelSummary | null>(
    null
  )
  const [vods, setVods] = useState<TwitchVOD[]>([])
  const [vodsLoading, setVodsLoading] = useState(false)

  useEffect(() => {
    if (!open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 关闭时清理二级页
      setVodChannel(null)
    }
  }, [open])

  const doSearch = useCallback(async (kw: string) => {
    const trimmed = kw.trim()
    if (!trimmed) {
      message.warning(t('请输入搜索关键词'))
      return
    }
    const seq = ++requestSeqRef.current
    setLoading(true)
    try {
      const list = await searchTwitchChannels(trimmed)
      if (seq !== requestSeqRef.current) return
      setChannels(list)
      setSearched(true)
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      message.error(err instanceof Error ? err.message : t('搜索失败'))
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [])

  /** 打开某频道的往期直播列表 */
  const openVods = useCallback(async (channel: TwitchChannelSummary) => {
    setVodChannel(channel)
    setVods([])
    setVodsLoading(true)
    try {
      setVods(await listTwitchVODs(channel.login))
    } catch (err) {
      message.error(
        err instanceof Error ? err.message : t('获取 Twitch 往期直播失败')
      )
    } finally {
      setVodsLoading(false)
    }
  }, [])

  const pickChannel = useCallback(
    (channel: TwitchChannelSummary) => {
      // 直播中直接添加；离线则进入往期直播，让用户挑一场
      if (channel.live) {
        onSelect(channel.url)
        onClose()
        return
      }
      void openVods(channel)
    },
    [onSelect, onClose, openVods]
  )

  const pickVod = useCallback(
    (vod: TwitchVOD) => {
      onSelect(vod.url || twitchVodUrl(vod.id))
      onClose()
    },
    [onSelect, onClose]
  )

  return (
    <FullscreenOverlay
      open={open}
      onClose={onClose}
      className="max-w-4xl h-[624px]"
      title={t('搜索 Twitch 频道')}
    >
      <div className="flex h-full flex-col">
        {/* 搜索区 */}
        <div className="mb-4 flex gap-3">
          <Input
            size="md"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void doSearch(keyword)
              }
            }}
            placeholder={t('搜索频道或主播')}
            className="flex-1"
          />
          <Button
            variant="primary"
            size="md"
            icon={<Search className="h-4 w-4" />}
            loading={loading}
            onClick={() => void doSearch(keyword)}
            className="h-[42px] shrink-0"
          >
            {t('搜索')}
          </Button>
        </div>

        {vodChannel ? (
          /* 往期直播二级页 */
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mb-3 flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                icon={<ArrowLeft className="h-4 w-4" />}
                onClick={() => setVodChannel(null)}
              >
                {t('返回')}
              </Button>
              <Text className="truncate text-sm font-semibold">
                {vodChannel.displayName} · {t('往期直播')}
              </Text>
            </div>
            <div className="zen-scroll min-h-0 flex-1 overflow-y-auto pr-0.5">
              {vodsLoading ? (
                <div className="flex h-32 items-center justify-center">
                  <Loader2
                    className="h-5 w-5 animate-spin"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  />
                </div>
              ) : vods.length === 0 ? (
                <div className="flex h-32 flex-col items-center justify-center gap-2 opacity-70">
                  <History className="h-6 w-6" />
                  <Text className="text-xs">{t('暂无往期直播')}</Text>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {vods.map((vod) => (
                    <button
                      key={vod.id}
                      type="button"
                      onClick={() => pickVod(vod)}
                      className="flex min-w-0 items-center gap-3 rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline-variant)] p-2 text-left transition-all hover:-translate-y-0.5 hover:border-[var(--md-sys-color-primary)] hover:shadow-sm"
                    >
                      <div className="relative h-[68px] w-[120px] shrink-0 overflow-hidden rounded-md bg-[var(--md-sys-color-surface-container-highest)]">
                        {vod.thumbnail && (
                          <img
                            src={vod.thumbnail}
                            alt=""
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        )}
                        <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 py-0.5 text-[10px] font-semibold leading-none text-white">
                          {formatDuration(vod.lengthSeconds)}
                        </span>
                      </div>
                      <div className="min-w-0 flex-1">
                        <Text
                          className="line-clamp-2 text-xs font-medium"
                          title={vod.title}
                        >
                          {vod.title || `VOD ${vod.id}`}
                        </Text>
                        <Text className="mt-1 truncate text-[11px] opacity-70">
                          {[
                            vod.game,
                            vod.views != null
                              ? t('{{count}} 次观看', {
                                  count: formatCountShort(vod.views),
                                })
                              : null,
                            vod.createdAt ? vod.createdAt.slice(0, 10) : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </Text>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          /* 频道结果 */
          <div className="zen-scroll min-h-0 flex-1 overflow-y-auto pr-0.5">
            {channels.length === 0 ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 opacity-70">
                <SearchX className="h-7 w-7" />
                <Text className="text-xs">
                  {searched ? t('没有找到相关频道') : t('搜索频道或主播')}
                </Text>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-2">
                {channels.map((ch) => (
                  <div
                    key={ch.login}
                    role="button"
                    tabIndex={0}
                    onClick={() => pickChannel(ch)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        pickChannel(ch)
                      }
                    }}
                    className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline-variant)] p-2.5 text-left transition-all hover:-translate-y-0.5 hover:border-[var(--md-sys-color-primary)] hover:shadow-sm"
                  >
                    <div className="h-10 w-10 shrink-0 overflow-hidden rounded-full bg-[var(--md-sys-color-surface-container-highest)]">
                      {ch.avatar ? (
                        <img
                          src={ch.avatar}
                          alt=""
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-sm font-semibold opacity-70">
                          {initials(ch.displayName)}
                        </div>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <Text className="truncate text-xs font-semibold">
                        {ch.displayName}
                      </Text>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px]">
                        {ch.live ? (
                          <>
                            <span className="flex shrink-0 items-center gap-1 whitespace-nowrap font-medium text-[var(--md-sys-color-error)]">
                              <span className="h-1.5 w-1.5 rounded-full bg-current" />
                              {t('直播中')}
                            </span>
                            <span className="min-w-0 truncate opacity-70">
                              {[
                                ch.game,
                                ch.viewers != null
                                  ? t('{{count}} 人观看', {
                                      count: formatCountShort(ch.viewers),
                                    })
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </>
                        ) : (
                          <span className="opacity-60">{t('离线')}</span>
                        )}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<History className="h-3.5 w-3.5" />}
                      className="shrink-0"
                      onClick={(e) => {
                        e.stopPropagation()
                        void openVods(ch)
                      }}
                    >
                      {t('往期直播')}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </FullscreenOverlay>
  )
}
