import { neteaseImageUrl, fallbackNcmAvatar } from '../utils/neteaseImage'
/**
 * 网易云搜索弹窗：从 B站 标题提取歌名并搜索，可试听或收藏到「我喜欢的音乐」。
 * 试听走本地 Audio 不进房间队列；收藏走 /playlist/tracks op=add，502 视为已存在。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Heart,
  Loader2,
  Music,
  Pause,
  Play,
  Search,
  SearchX,
} from 'lucide-react'
import { apiGet, apiPost } from '../musicApi'
import { message } from '@/components/ui/message'
import { LoadingLine } from '@/components/ui/LoadingLine'
import { CloudModal } from './CloudModal'
import { prefetchUserPlaylists } from '../userPlaylists'
import { extractSongTitle } from '../utils/songTitle'
import { cn, formatDurationMs } from '@/lib/utils'
import { t } from '@/i18n'

interface NcmSearchModalProps {
  open: boolean
  /** B站 视频标题（自动提取歌曲名的来源） */
  sourceTitle: string
  onClose: () => void
}

/** 搜索结果条目，兼容 cloudsearch 与老 /search 两种结构 */
interface CloudsearchSong {
  id: number
  name: string
  ar?: Array<{ name?: string }>
  al?: { name?: string; picUrl?: string }
  dt?: number
  artists?: Array<{ name?: string }>
  album?: { name?: string; picUrl?: string }
  duration?: number
  fee?: number
}

interface NcmCloudsearchResponse {
  code?: number
  result?: {
    songs?: CloudsearchSong[]
  }
}

interface NcmSongLite {
  songId: number
  name: string
  artist: string
  cover: string
  durationMs: number
  vip: boolean
}

/** 搜索结果条数上限 */
const SEARCH_LIMIT = 20

/** 搜索条目 → 精简结构，兼容两种响应字段 */
function mapSong(song: CloudsearchSong): NcmSongLite {
  return {
    songId: song.id,
    name: song.name,
    artist: (song.ar ?? song.artists ?? [])
      .map((a) => a.name)
      .filter(Boolean)
      .join(' / '),
    cover: song.al?.picUrl ?? song.album?.picUrl ?? '',
    durationMs: song.dt ?? song.duration ?? 0,
    vip: song.fee === 1 || song.fee === 4,
  }
}

export function NcmSearchModal({
  open,
  sourceTitle,
  onClose,
}: NcmSearchModalProps) {
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<NcmSongLite[]>([])
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)
  /** 当前试听中的歌曲（本地 Audio，不进房间队列） */
  const [auditionId, setAuditionId] = useState<number | null>(null)
  const auditionRef = useRef<HTMLAudioElement | null>(null)
  /** 正在收藏的歌曲 id（行内 busy 态，防重复点击） */
  const [favBusyId, setFavBusyId] = useState<number | null>(null)
  /** 已红心 id 集，null 表示未加载且静默不回显 */
  const [likedIds, setLikedIds] = useState<Set<number> | null>(null)
  /** 搜索竞态序号（过期响应丢弃） */
  const searchSeqRef = useRef(0)

  const stopAudition = useCallback(() => {
    auditionRef.current?.pause()
    auditionRef.current = null
    setAuditionId(null)
  }, [])

  /** cloudsearch 主端点失败时回退 /search */
  const runSearch = useCallback(async (kw: string) => {
    const trimmed = kw.trim()
    searchSeqRef.current++
    const seq = searchSeqRef.current
    if (!trimmed) {
      setResults([])
      setSearched(false)
      return
    }
    setSearching(true)
    try {
      const { data, ok } = await apiGet<NcmCloudsearchResponse>(
        `/api/music/ncm/cloudsearch?keywords=${encodeURIComponent(trimmed)}&limit=${SEARCH_LIMIT}`
      )
      let songs = ok ? data?.result?.songs : undefined
      if (!Array.isArray(songs)) {
        const fb = await apiGet<NcmCloudsearchResponse>(
          `/api/music/ncm/search?keywords=${encodeURIComponent(trimmed)}&limit=${SEARCH_LIMIT}`
        )
        songs = fb.data?.result?.songs
      }
      if (seq !== searchSeqRef.current) return
      setResults(Array.isArray(songs) ? songs.map(mapSong) : [])
      setSearched(true)
    } catch (err) {
      console.error('[NcmSearchModal] 搜索失败:', err)
      if (seq !== searchSeqRef.current) return
      message.error(t('搜索失败，请稍后重试'))
      setResults([])
      setSearched(true)
    } finally {
      if (seq === searchSeqRef.current) setSearching(false)
    }
  }, [])

  /** 拉取红心列表用于回显，未登录 / 失败静默；uid 取 /user/account */
  const loadLikedIds = useCallback(async () => {
    try {
      const acc = await apiGet<{ account?: { id?: number } }>(
        `/api/music/ncm/user/account?timestamp=${Date.now()}`
      )
      const uid = acc?.data?.account?.id
      if (!uid) return
      const res = await apiGet<{ ids?: number[] }>(
        `/api/music/ncm/likelist?uid=${uid}&timestamp=${Date.now()}`
      )
      if (Array.isArray(res?.data?.ids)) {
        setLikedIds(new Set(res.data.ids))
      }
    } catch (err) {
      console.error('[NcmSearchModal] 红心列表获取失败:', err)
    }
  }, [])

  // 仅在 open false→true 时初始化，open 期间标题变化不重跑，避免清掉用户输入
  // setTimeout(0) 规避 effect 内同步 setState
  const wasOpenRef = useRef(false)
  useEffect(() => {
    if (!open || wasOpenRef.current) return
    wasOpenRef.current = true
    const timer = setTimeout(() => {
      const kw = extractSongTitle(sourceTitle)
      setKeyword(kw)
      if (kw) void runSearch(kw)
      void loadLikedIds()
    }, 0)
    return () => {
      clearTimeout(timer)
      // 清理时复位标记，保证重挂载后仍能初始化
      wasOpenRef.current = false
    }
  }, [open, sourceTitle, runSearch, loadLikedIds])

  // 关闭时复位状态并停试听
  useEffect(() => {
    if (open) return
    const timer = setTimeout(() => {
      wasOpenRef.current = false
      stopAudition()
      setResults([])
      setSearched(false)
      setFavBusyId(null)
      setLikedIds(null)
    }, 0)
    return () => clearTimeout(timer)
  }, [open, stopAudition])

  /** 试听开关：本地 Audio 播放 standard 音质（点同一首 = 停止） */
  const toggleAudition = useCallback(
    (song: NcmSongLite) => {
      if (auditionRef.current) {
        auditionRef.current.pause()
        auditionRef.current = null
        if (auditionId === song.songId) {
          setAuditionId(null)
          return
        }
      }
      const audio = new Audio(
        `/api/music/stream?songId=${song.songId}&level=standard`
      )
      audio.volume = 0.8
      audio.onerror = () => {
        message.error(song.vip ? t('VIP 歌曲需登录后试听') : t('试听失败'))
        if (auditionRef.current === audio) {
          auditionRef.current = null
          setAuditionId(null)
        }
      }
      auditionRef.current = audio
      setAuditionId(song.songId)
      void audio.play().catch(() => {
        if (auditionRef.current === audio) {
          auditionRef.current = null
          setAuditionId(null)
        }
      })
    },
    [auditionId]
  )

  /** 收藏到「我喜欢的音乐」：specialType 为 5 或名称匹配，502 视为已存在 */
  const favoriteToLiked = useCallback(
    async (song: NcmSongLite) => {
      if (favBusyId != null) return
      setFavBusyId(song.songId)
      try {
        const playlists = await prefetchUserPlaylists()
        const liked = playlists.find(
          (p) => p.specialType === 5 || p.name.includes('喜欢的音乐')
        )
        if (!liked) {
          message.error(t('未找到「我喜欢的音乐」歌单，请确认已登录网易云账号'))
          return
        }
        const { data } = await apiPost<{
          code?: number
          body?: { code?: number }
        }>(`/api/music/ncm/playlist/tracks?timestamp=${Date.now()}`, {
          op: 'add',
          pid: liked.id,
          tracks: String(song.songId),
        })
        const code = data?.code ?? data?.body?.code
        if (code === 200 || code === 502) {
          message.success(
            code === 502 ? t('已在我喜欢的音乐中') : t('已添加到我喜欢的音乐')
          )
          // 502 也点亮红心
          setLikedIds((prev) => {
            const next = new Set(prev ?? [])
            next.add(song.songId)
            return next
          })
        } else {
          message.error(t('收藏失败'))
        }
      } catch (err) {
        console.error('[NcmSearchModal] 收藏到我喜欢的音乐失败:', err)
        message.error(t('收藏失败，请确认已登录网易云账号'))
      } finally {
        setFavBusyId(null)
      }
    },
    [favBusyId]
  )

  if (!open) return null

  return (
    /* z-85 低于添加到歌单面板的 z-90，收藏面板叠于本弹窗之上 */
    <CloudModal
      open={open}
      portal
      zIndex={85}
      width="300px"
      height="min(500px, calc(100vh - 160px))"
      onClose={onClose}
    >
      {(unfoldDone) => (
        <div className="absolute inset-0 flex flex-col overflow-hidden">
          
          <div
            className="pointer-events-none absolute left-5 top-9 select-none text-[52px] font-bold leading-none"
            style={{
              color: 'rgba(255, 255, 255, 0.08)',
              animation: 'cloud-add-watermark-in 0.2s 0.35s both',
            }}
            aria-hidden="true"
          >
            SEARCH
          </div>

          
          <div
            className="relative z-[1] mt-7 shrink-0 text-center text-[15px] font-bold text-white"
            style={{ animation: 'cloud-add-title-in 0.2s 0.25s both' }}
          >
            {t('在网易云搜索')}
          </div>

          {/* 关键词可手动修正，Enter 或按钮重新搜索 */}
          {unfoldDone && (
            <div className="relative z-[1] mx-6 mt-3 flex shrink-0 items-center gap-1.5">
              <input
                type="text"
                value={keyword}
                autoFocus
                autoComplete="off"
                placeholder={t('歌曲名')}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void runSearch(keyword)
                }}
                className="h-8 min-w-0 flex-1 border bg-transparent px-2.5 text-xs text-white outline-none placeholder:text-white/40"
                style={{
                  borderColor: 'rgba(255, 255, 255, 0.4)',
                  caretColor: '#ffffff',
                }}
                onFocus={(e) => {
                  e.currentTarget.style.borderColor = '#ffffff'
                }}
                onBlur={(e) => {
                  e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.4)'
                }}
              />
              <button
                type="button"
                onClick={() => void runSearch(keyword)}
                disabled={searching}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border text-white transition-colors hover:bg-white/10 disabled:opacity-40"
                style={{ borderColor: 'rgba(255, 255, 255, 0.4)' }}
                title={t('搜索')}
                aria-label={t('搜索')}
              >
                {searching ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Search className="h-4 w-4" />
                )}
              </button>
            </div>
          )}

          {/* 展开动画结束后挂载结果列表 */}
          <div className="relative z-[1] mt-3 min-h-0 flex-1 overflow-y-auto px-4 pb-4">
            {unfoldDone && searching && results.length === 0 && (
              <LoadingLine
                text={t('正在搜索…')}
                spinnerClassName="h-3.5 w-3.5"
                className="h-auto py-10 text-white/55"
              />
            )}
            {unfoldDone && !searching && searched && results.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-xs text-white/55">
                <SearchX className="h-5 w-5 opacity-40" />
                {t('未找到相关歌曲，换个关键词试试')}
              </div>
            )}
            {unfoldDone &&
              results.map((song) => {
                const auditioning = auditionId === song.songId
                const liked = likedIds?.has(song.songId) ?? false
                return (
                  <div
                    key={song.songId}
                    className="flex items-center gap-2.5 rounded py-1.5 pr-1 transition-colors hover:bg-white/10"
                  >
                    
                    <span className="relative h-10 w-10 shrink-0 overflow-hidden rounded-sm bg-white/8">
                      {song.cover ? (
                        <img
                          src={neteaseImageUrl(song.cover, 80)}
                          onError={fallbackNcmAvatar}
                          alt=""
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <span className="flex h-full w-full items-center justify-center">
                          <Music className="h-4 w-4 opacity-40" />
                        </span>
                      )}
                    </span>
                    
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1">
                        <span className="truncate text-xs font-bold text-white">
                          {song.name}
                        </span>
                        {song.vip && (
                          <span className="shrink-0 rounded border border-white/40 px-0.5 text-[9px] font-bold leading-tight text-white/55">
                            VIP
                          </span>
                        )}
                      </span>
                      <span className="block truncate text-[10px] text-white/55">
                        {song.artist || '—'}
                      </span>
                    </span>
                    
                    <span className="shrink-0 text-[10px] tabular-nums text-white/55">
                      {formatDurationMs(song.durationMs)}
                    </span>
                    
                    <span className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => toggleAudition(song)}
                        className={cn(
                          'flex h-6 w-6 items-center justify-center rounded text-white transition-colors hover:bg-white/15',
                          auditioning && 'bg-white/15'
                        )}
                        title={auditioning ? t('停止试听') : t('试听')}
                        aria-label={auditioning ? t('停止试听') : t('试听')}
                      >
                        {auditioning ? (
                          <Pause className="h-3.5 w-3.5" />
                        ) : (
                          <Play className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={favBusyId != null}
                        onClick={() => void favoriteToLiked(song)}
                        className={cn(
                          'flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-white/15 disabled:opacity-60',
                          liked ? 'text-[#ff4757]' : 'text-white'
                        )}
                        title={
                          liked
                            ? t('已在我喜欢的音乐中')
                            : t('收藏到我喜欢的音乐')
                        }
                        aria-label={
                          liked
                            ? t('已在我喜欢的音乐中')
                            : t('收藏到我喜欢的音乐')
                        }
                      >
                        {favBusyId === song.songId ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Heart
                            className="h-3.5 w-3.5"
                            fill={liked ? 'currentColor' : 'none'}
                          />
                        )}
                      </button>
                    </span>
                  </div>
                )
              })}
          </div>
        </div>
      )}
    </CloudModal>
  )
}
