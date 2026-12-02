/** 突发新闻详情弹窗：targetType/targetId 优先，3000 或缺失时从 url 解析；详情缓存并去重在途请求 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { Socket } from 'socket.io-client'
import { apiGet } from '../musicApi'
import { message } from '@/components/ui/message'
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard'
import type { NcmBannerItem, NcmSong } from '../types'
import { songToUpsertItem, useQueueAdd } from '../hooks/useQueueAdd'
import { useMusicPlayer } from '../hooks/useMusicPlayer'
import { useMusicStore } from '../store'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

const RESOLVABLE_TARGET_TYPES = new Set([1, 10, 1000, 1004])

type BreakingNewsKind =
  'song' | 'album' | 'playlist' | 'mv' | 'external' | 'fallback'

interface BreakingNewsDetailData {
  kind: BreakingNewsKind
  title: string
  subtitle: string
  desc: string
  stats: string
  cover: string
  shareUrl: string
  song?: NcmSong
}

function mapBannerSong(s: {
  id: number
  name: string
  ar?: Array<{ name?: string }>
  al?: { name?: string; picUrl?: string }
  dt?: number
  duration?: number
  fee?: number
}): NcmSong {
  return {
    songId: s.id,
    name: s.name,
    artist: (s.ar ?? [])
      .map((a) => a.name)
      .filter(Boolean)
      .join(' / '),
    album: s.al?.name ?? '',
    cover: s.al?.picUrl ?? '',
    durationMs: s.dt ?? s.duration ?? 0,
    vip: s.fee === 1 || s.fee === 4,
  }
}

const toValidNumber = (value: unknown): number | null => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const toValidResourceId = (value: unknown): number | null => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

const normalizeUrl = (value: string | undefined): string =>
  typeof value === 'string' ? value.trim() : ''

/** URL → { type, id }：支持 orpheus:// 私有协议与音乐网页链接 */
export const parseBreakingNewsTargetFromUrl = (rawUrl: string | undefined) => {
  const url = normalizeUrl(rawUrl)
  if (!url) return { type: null as number | null, id: null as number | null }

  const patterns = [
    { type: 1004, regex: /(?:orpheus:\/\/mv\/|[#/]mv\?id=|\/mv\/)(\d+)/i },
    {
      type: 10,
      regex: /(?:orpheus:\/\/album\/|[#/]album\?id=|\/album\/)(\d+)/i,
    },
    {
      type: 1000,
      regex: /(?:orpheus:\/\/playlist\/|[#/]playlist\?id=|\/playlist\/)(\d+)/i,
    },
    { type: 1, regex: /(?:orpheus:\/\/song\/|[#/]song\?id=|\/song\/)(\d+)/i },
  ]

  for (const item of patterns) {
    const matched = url.match(item.regex)
    const parsedId = toValidResourceId(matched && matched[1])
    if (parsedId) return { type: item.type as number | null, id: parsedId }
  }

  return { type: null as number | null, id: null as number | null }
}

/** targetType 为 3000 或缺失时从 url 派生目标 */
export const resolveBreakingNewsTarget = (banner: NcmBannerItem | null) => {
  const targetType = toValidNumber(banner?.targetType)
  const targetId = toValidResourceId(banner?.targetId)
  const parsedTarget = parseBreakingNewsTargetFromUrl(banner?.url)

  const type =
    (targetType === 3000 && parsedTarget.type) ||
    (!targetType && parsedTarget.type)
      ? parsedTarget.type
      : targetType
  const id =
    (targetType === 3000 && parsedTarget.id) ||
    (!targetId && parsedTarget.id && parsedTarget.type === type)
      ? parsedTarget.id
      : targetId

  return { type, id }
}

const buildShareUrl = (type: number | null, id: number | null): string => {
  if (!id) return ''
  if (type === 1) return `https://music.163.com/#/song?id=${id}`
  if (type === 10) return `https://music.163.com/#/album?id=${id}`
  if (type === 1000) return `https://music.163.com/#/playlist?id=${id}`
  if (type === 1004) return `https://music.163.com/mv?id=${id}`
  return ''
}

/** 详情缓存与在途请求去重，按目标键 */
const detailCache = new Map<string, BreakingNewsDetailData>()
const pendingDetailRequests = new Map<string, Promise<BreakingNewsDetailData>>()

const getCacheKey = (banner: NcmBannerItem | null): string => {
  const { type, id } = resolveBreakingNewsTarget(banner)
  return `${type ?? 'unknown'}:${id ?? 'no-id'}:${normalizeUrl(banner?.url) || 'no-url'}`
}

const formatCount = (value: number | undefined): string => {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) return '0'
  if (num >= 100000000)
    return t('{{value}}亿', { value: (num / 100000000).toFixed(1) })
  if (num >= 10000) return t('{{value}}万', { value: (num / 10000).toFixed(1) })
  return `${Math.round(num)}`
}

async function fetchBreakingNewsDetail(
  banner: NcmBannerItem | null
): Promise<BreakingNewsDetailData> {
  if (!banner) throw new Error(t('缺少 banner 信息'))
  const { type, id } = resolveBreakingNewsTarget(banner)
  const fallbackCover = banner.pic || banner.imageUrl || ''

  if (type === 1) {
    const res = await apiGet<{
      songs?: Array<{
        id: number
        name: string
        ar?: Array<{ name?: string }>
        al?: { name?: string; picUrl?: string }
        dt?: number
        fee?: number
      }>
    }>(`/api/music/ncm/song/detail?ids=${id}`)
    const raw = res.data?.songs ?? []
    if (raw.length === 0) throw new Error(t('未获取到歌曲信息'))
    const song = mapBannerSong(raw[0])
    return {
      kind: 'song',
      title: song.name || t('未命名歌曲'),
      subtitle: song.artist || t('未知歌手'),
      desc: t('收录于专辑《{{value}}》', {
        value: song.album || t('未知专辑'),
      }),
      stats: song.songId
        ? t('歌曲 ID: {{songId}}', { songId: song.songId })
        : t('不可播放'),
      cover: song.cover || fallbackCover,
      shareUrl: buildShareUrl(type, song.songId),
      song,
    }
  }

  if (type === 10) {
    const res = await apiGet<{
      album?: {
        name?: string
        picUrl?: string
        description?: string
        company?: string
        size?: number
        subCount?: number
        artists?: Array<{ name?: string }>
      }
    }>(`/api/music/ncm/album?id=${id}`)
    const album = res.data?.album
    if (!album) throw new Error(t('未获取到专辑信息'))
    const artistText =
      (album.artists ?? [])
        .map((a) => a.name)
        .filter(Boolean)
        .join(' / ') || t('未知艺术家')
    return {
      kind: 'album',
      title: album.name || t('未命名专辑'),
      subtitle: artistText,
      desc: album.description || album.company || t('暂无专辑简介'),
      stats: t('{{value}} 首歌曲 · {{value2}} 收藏', {
        value: album.size ?? 0,
        value2: formatCount(album.subCount || undefined),
      }),
      cover: album.picUrl || fallbackCover,
      shareUrl: buildShareUrl(type, id),
    }
  }

  if (type === 1000) {
    const res = await apiGet<{
      playlist?: {
        name?: string
        creator?: { nickname?: string }
        description?: string
        trackCount?: number
        playCount?: number
        coverImgUrl?: string
      }
    }>(`/api/music/ncm/playlist/detail?id=${id}`)
    const playlist = res.data?.playlist
    if (!playlist) throw new Error(t('未获取到歌单信息'))
    return {
      kind: 'playlist',
      title: playlist.name || t('未命名歌单'),
      subtitle: playlist.creator?.nickname
        ? `by ${playlist.creator.nickname}`
        : t('官方推荐'),
      desc: playlist.description || t('暂无歌单简介'),
      stats: t('{{value}} 首歌曲 · {{value2}} 播放', {
        value: playlist.trackCount ?? 0,
        value2: formatCount(playlist.playCount),
      }),
      cover: playlist.coverImgUrl || fallbackCover,
      shareUrl: buildShareUrl(type, id),
    }
  }

  if (type === 1004) {
    const res = await apiGet<{
      data?: {
        name?: string
        artists?: Array<{ name?: string }>
        artistName?: string
        publishTime?: string
        playCount?: number
        subCount?: number
        desc?: string
        briefDesc?: string
        cover?: string
        id?: number
      }
    }>(`/api/music/ncm/mv/detail?mvid=${id}`)
    const mv = res.data?.data
    if (!mv) throw new Error(t('未获取到 MV 信息'))
    const artistText =
      (mv.artists ?? [])
        .map((a) => a.name)
        .filter(Boolean)
        .join(' / ') ||
      mv.artistName ||
      t('未知艺人')
    const publishTime =
      typeof mv.publishTime === 'string' ? mv.publishTime.trim() : ''
    return {
      kind: 'mv',
      title: mv.name || t('未命名 MV'),
      subtitle: publishTime ? `${artistText} · ${publishTime}` : artistText,
      desc: mv.desc || mv.briefDesc || t('暂无 MV 简介'),
      stats: t('{{value}} 播放 · {{value2}} 收藏', {
        value: formatCount(mv.playCount),
        value2: formatCount(mv.subCount),
      }),
      cover: mv.cover || fallbackCover,
      shareUrl: buildShareUrl(type, mv.id ?? id),
    }
  }

  const external = normalizeUrl(banner.url)
  return {
    kind: 'external',
    title: banner.typeTitle || t('外部内容'),
    subtitle: external ? t('将通过系统浏览器打开') : t('暂无外部链接'),
    desc: t('该内容暂不支持站内解析，点击主按钮可尝试打开原始链接。'),
    stats: external ? t('已检测到可用外链') : t('无可用链接'),
    cover: fallbackCover,
    shareUrl: external,
  }
}

export async function getBreakingNewsDetail(
  banner: NcmBannerItem | null
): Promise<BreakingNewsDetailData> {
  const key = getCacheKey(banner)
  const cached = detailCache.get(key)
  if (cached) return cached
  const pending = pendingDetailRequests.get(key)
  if (pending) return pending
  const request = fetchBreakingNewsDetail(banner)
    .then((detail) => {
      detailCache.set(key, detail)
      return detail
    })
    .finally(() => {
      pendingDetailRequests.delete(key)
    })
  pendingDetailRequests.set(key, request)
  return request
}

/** idle 预取队列，每批 2 个 */
const prefetchQueue: NcmBannerItem[] = []
let prefetchScheduled = false
const queuedKeys = new Set<string>()

const scheduleIdle = (callback: () => void) => {
  if (typeof window !== 'undefined' && window.requestIdleCallback) {
    window.requestIdleCallback(callback, { timeout: 1800 })
    return
  }
  setTimeout(callback, 700)
}

const runPrefetchQueue = async () => {
  prefetchScheduled = false
  const batch = prefetchQueue.splice(0, 2)
  batch.forEach((banner) => queuedKeys.delete(getCacheKey(banner)))
  await Promise.all(
    batch.map((banner) => getBreakingNewsDetail(banner).catch(() => null))
  )
  if (prefetchQueue.length > 0) {
    prefetchScheduled = true
    scheduleIdle(runPrefetchQueue)
  }
}

export function prefetchBreakingNewsDetails(banners: NcmBannerItem[] = []) {
  if (!Array.isArray(banners) || banners.length === 0) return
  banners.forEach((banner) => {
    const { type, id } = resolveBreakingNewsTarget(banner)
    if (!RESOLVABLE_TARGET_TYPES.has(type ?? 0) || !id) return
    const key = getCacheKey(banner)
    if (
      detailCache.has(key) ||
      pendingDetailRequests.has(key) ||
      queuedKeys.has(key)
    )
      return
    queuedKeys.add(key)
    prefetchQueue.push(banner)
  })
  if (prefetchScheduled || prefetchQueue.length === 0) return
  prefetchScheduled = true
  scheduleIdle(runPrefetchQueue)
}

function primaryActionLabel(type: number | null): string {
  if (type === 1) return t('立即播放')
  if (type === 10) return t('打开专辑')
  if (type === 1000) return t('打开歌单')
  if (type === 1004) return t('打开链接')
  return t('打开链接')
}

export interface BreakingNewsModalProps {
  banner: NcmBannerItem | null
  socket: Socket | null
  roomId?: string
  // 立即播放需队列管理权限
  canManage: boolean
  onClose: () => void
}

const FRAME_CORNERS = [
  'left-[-1px] top-[-1px] border-l-2 border-t-2',
  'right-[-1px] top-[-1px] border-r-2 border-t-2',
  'right-[-1px] bottom-[-1px] border-r-2 border-b-2',
  'left-[-1px] bottom-[-1px] border-l-2 border-b-2',
] as const

export function BreakingNewsModal({
  banner,
  socket,
  roomId,
  canManage,
  onClose,
}: BreakingNewsModalProps) {
  const { add } = useQueueAdd(socket, roomId, canManage)
  const { playSong } = useMusicPlayer()
  const [loading, setLoading] = useState(false)
  const copy = useCopyToClipboard()
  const [errorText, setErrorText] = useState('')
  const [detail, setDetail] = useState<BreakingNewsDetailData | null>(null)
  /** 弹窗请求代际，关闭或切换时作废旧请求 */
  const requestSerialRef = useRef(0)

  const resolved = useMemo(() => resolveBreakingNewsTarget(banner), [banner])
  const typeText =
    resolved.type === 1
      ? 'SONG'
      : resolved.type === 10
        ? 'ALBUM'
        : resolved.type === 1000
          ? 'PLAYLIST'
          : resolved.type === 1004
            ? 'MV'
            : resolved.type === 3000
              ? 'EXTERNAL'
              : 'UNKNOWN'
  const displayTypeTitle = banner?.typeTitle || 'BREAKING NEWS'
  const shareUrl = detail?.shareUrl || buildShareUrl(resolved.type, resolved.id)
  const coverUrl = detail?.cover || banner?.pic || banner?.imageUrl || ''
  const displayTitle = detail?.title || 'BREAKING NEWS'
  const displaySubtitle = detail?.subtitle || t('暂无副标题')
  const displayDesc = detail?.desc || t('暂无详细内容')
  const displayStats = detail?.stats || ''
  const primaryLabel = primaryActionLabel(resolved.type)

  useEffect(() => {
    if (!banner) {
      requestSerialRef.current += 1
      return
    }
    const serial = ++requestSerialRef.current
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 外部目标切换驱动的详情加载，复位与请求同步发起
    setLoading(true)
    setErrorText('')
    setDetail(null)
    getBreakingNewsDetail(banner)
      .then((next) => {
        if (serial !== requestSerialRef.current) return
        setDetail(next)
      })
      .catch((err: unknown) => {
        if (serial !== requestSerialRef.current) return
        const msg = err instanceof Error ? err.message : t('获取详情失败')
        setErrorText(msg)
      })
      .finally(() => {
        if (serial === requestSerialRef.current) setLoading(false)
      })
  }, [banner])

  useEffect(() => {
    const handleKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && banner) onClose()
    }
    window.addEventListener('keydown', handleKeydown)
    return () => window.removeEventListener('keydown', handleKeydown)
  }, [banner, onClose])

  if (!banner) return null

  const handlePrimary = async () => {
    const { type, id } = resolved

    if (type === 1) {
      const song = detail?.song
      if (!song) {
        message.error(t('歌曲信息加载失败'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }
      if (!canManage) {
        message.info(t('仅房主 / 房管可添加队列'))
        return
      }
      add(songToUpsertItem(song))
      playSong({
        id: -1,
        roomId,
        songId: song.songId,
        name: song.name,
        artist: song.artist,
        album: song.album,
        cover: song.cover,
        durationMs: song.durationMs,
        vip: song.vip,
        order: 0,
        addedBy: '',
      })
      onClose()
      return
    }

    if (type === 10 || type === 1000) {
      if (!id) {
        message.error(type === 10 ? t('专辑信息缺失') : t('歌单信息缺失'))
        return
      }
      useMusicStore.getState().setPendingMyDetail({
        kind: type === 10 ? 'album' : 'playlist',
        id,
        name: detail?.title || displayTypeTitle,
      })
      useMusicStore.getState().setPage('mymusic')
      onClose()
      return
    }

    const url = shareUrl || undefined
    if (!url) {
      message.info(t('暂不支持该类型'))
      return
    }
    window.open(url, '_blank')
    onClose()
  }

  const handleCopy = async () => {
    if (!shareUrl) {
      message.info(t('暂无可复制链接'))
      return
    }
    await copy(shareUrl, {
      successMessage: t('链接已复制'),
      errorMessage: t('复制失败'),
    })
  }

  return (
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center p-6"
      style={{
        backgroundColor: 'rgba(0,0,0,0.55)',
        backdropFilter: 'blur(7px)',
      }}
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Breaking News Detail"
        className={cn(
          'relative flex h-[min(520px,calc(100vh-56px))] w-[min(940px,100vw-48px)] flex-col overflow-hidden p-6 zen-dropdown-enter'
        )}
        style={{
          backgroundColor:
            'color-mix(in srgb, var(--md-sys-color-surface) 96%, transparent)',
          border:
            '1px solid color-mix(in srgb, var(--md-sys-color-outline) 55%, transparent)',
          boxShadow: '0 26px 54px rgba(0, 0, 0, 0.35)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundImage:
              'linear-gradient(135deg, transparent 0%, transparent 43%, color-mix(in srgb, var(--md-sys-color-on-surface) 7%, transparent) 43%, color-mix(in srgb, var(--md-sys-color-on-surface) 7%, transparent) 44%, transparent 44%, transparent 100%)',
          }}
        />
        
        {FRAME_CORNERS.map((pos) => (
          <span
            key={pos}
            className={cn('absolute h-2.5 w-2.5', pos)}
            style={{ borderColor: 'var(--md-sys-color-on-surface)' }}
            aria-hidden="true"
          />
        ))}

        
        <div className="mb-[18px] flex shrink-0 items-center justify-between">
          <span
            className="px-3.5 py-1 text-[13px] font-bold tracking-wider"
            style={{
              backgroundColor: 'var(--md-sys-color-on-surface)',
              color: 'var(--md-sys-color-surface)',
            }}
          >
            BREAKING NEWS
          </span>
          <div className="flex items-center gap-2">
            <span
              className="border px-2 py-[3px] text-[11px] font-bold tracking-wider"
              style={{
                borderColor:
                  'color-mix(in srgb, var(--md-sys-color-outline) 55%, transparent)',
                color: 'var(--md-sys-color-on-surface)',
                backgroundColor:
                  'color-mix(in srgb, var(--md-sys-color-on-surface) 4%, transparent)',
              }}
            >
              {displayTypeTitle}
            </span>
            <span
              className="border px-[7px] py-[3px] text-[11px] font-bold tracking-wider"
              style={{
                borderColor:
                  'color-mix(in srgb, var(--md-sys-color-outline) 55%, transparent)',
                color: 'var(--md-sys-color-on-surface)',
                backgroundColor:
                  'color-mix(in srgb, var(--md-sys-color-on-surface) 4%, transparent)',
              }}
            >
              {typeText}
            </span>
          </div>
        </div>

        
        <div className="flex min-h-0 flex-1 gap-[18px]">
          
          <div
            className="w-[42%] shrink-0 overflow-hidden"
            style={{
              border:
                '1px solid color-mix(in srgb, var(--md-sys-color-on-surface) 20%, transparent)',
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent)',
            }}
          >
            {coverUrl ? (
              <img
                src={coverUrl}
                alt={displayTypeTitle}
                className="h-full w-full object-cover"
                draggable={false}
                loading="lazy"
                decoding="async"
              />
            ) : (
              <div className="flex h-full items-center justify-center text-[13px] font-bold text-[var(--md-sys-color-on-surface-variant)]">
                NO IMAGE
              </div>
            )}
          </div>

          
          <div className="flex min-w-0 flex-1 flex-col items-start">
            <h2 className="w-full break-words text-[28px] font-bold leading-[1.25] text-[var(--md-sys-color-on-surface)]">
              {displayTitle}
            </h2>
            <div className="mt-2 text-[14px] font-bold text-[var(--md-sys-color-on-surface-variant)]">
              {displaySubtitle}
            </div>
            <div
              className="zen-scroll mt-[14px] max-h-[160px] w-full overflow-y-auto whitespace-pre-wrap text-[14px] font-medium leading-[1.7] text-[var(--md-sys-color-on-surface)]"
              style={{
                color:
                  'color-mix(in srgb, var(--md-sys-color-on-surface) 80%, transparent)',
              }}
            >
              {displayDesc}
            </div>
            {displayStats && (
              <div className="mt-2.5 text-[12px] font-bold text-[var(--md-sys-color-on-surface-variant)]">
                {displayStats}
              </div>
            )}
            {loading && (
              <div className="mt-2.5 flex items-center gap-2 text-[12px] font-medium text-[var(--md-sys-color-on-surface-variant)]">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t('正在加载详情…')}
              </div>
            )}
            {errorText && (
              <div className="mt-2.5 text-[12px] font-medium text-[var(--md-sys-color-error)]">
                {errorText}
              </div>
            )}

            
            <div className="mt-auto flex w-full gap-2.5 pt-[18px]">
              <button
                type="button"
                className="h-9 min-w-32 border text-[13px] font-bold tracking-wide transition-transform duration-200 hover:-translate-y-px"
                style={{
                  backgroundColor: 'var(--md-sys-color-on-surface)',
                  color: 'var(--md-sys-color-surface)',
                  borderColor:
                    'color-mix(in srgb, var(--md-sys-color-outline) 55%, transparent)',
                }}
                onClick={() => {
                  void handlePrimary()
                }}
              >
                {primaryLabel}
              </button>
              <button
                type="button"
                className="h-9 min-w-32 border text-[13px] font-bold tracking-wide transition-all duration-200 hover:-translate-y-px hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_12%,transparent)]"
                style={{
                  backgroundColor:
                    'color-mix(in srgb, var(--md-sys-color-on-surface) 6%, transparent)',
                  color: 'var(--md-sys-color-on-surface)',
                  borderColor:
                    'color-mix(in srgb, var(--md-sys-color-outline) 55%, transparent)',
                }}
                onClick={() => {
                  void handleCopy()
                }}
              >
                {t('复制链接')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
