import { useState, useMemo } from 'react'
import {
  Play,
  Trash2,
  Film,
  Monitor,
  ListVideo,
  Maximize,
  Repeat,
  Loader2,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Switch } from '@/components/ui/Switch'
import { Text, Paragraph } from '@/components/ui/Typography'
import { Tag } from '@/components/ui/Tag'
import { Select } from '@/components/ui/Select'
import { Modal } from '@/components/ui/Modal'
import { message } from '@/components/ui/message'
import { useSocket } from '@/hooks/useSocket'
import {
  useRoomStore,
  type CrawlerSourceMeta,
  type Movie,
} from '@/store/roomStore'
import {
  resolveBilibiliWithOptions,
  resolveBilibiliLive,
} from '@/modules/bilibili/bilibiliApi'
import { extractLiveRoomId } from '@/modules/bilibili/live'
import { isTwitchLiveUrl } from '@/modules/twitch/live'
import {
  extractBvid,
  extractBangumiId,
  resolveBilibiliViaCli,
  resolveBangumiViaCli,
} from '@/modules/bilibili/cliApi'
import type { ResolvedSource } from '@/modules/bilibili/types'
import { BilibiliParseSettings } from './BilibiliParseSettings'
import { LiveRouteSettings } from './LiveRouteSettings'
import { MovieRuntimeSettings } from './MovieRuntimeSettings'
import { AnichLineSelect } from './AnichLineSelect'
import {
  getEffectivePreferMp4,
  getActiveCliProxyUrl,
  resolveBilibiliCliProxyDecision,
} from '@/modules/movie-source/resolver'
import { useBilibiliParsePreferences } from '@/modules/bilibili/parseOptions'
import { useCliAgentStore } from '@/store/cliAgentStore'
import {
  getHdrSupport,
  hdrUnsupportedLabel,
  hdrUnsupportedMessage,
  isHdrQn,
} from '@/modules/player/hdr-capability'
import { getEmbyApiMovieSource, resolveEmby } from '@/modules/emby/embyApi'
import { resolveJellyfin } from '@/modules/jellyfin/jellyfinApi'
import type { EmbyVersionInfo } from '@/modules/emby/types'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'
import {
  needsCrawlerRefresh,
  refreshCrawlerMovie,
} from '@/modules/crawler/playback'

interface MovieListPanelProps {
  isHost: boolean
  /** 影片管理权限（房管）：可切换/删除影片；订阅方向与清晰度重解析仍属房主 */
  canManage?: boolean
}

const SOURCE_LABELS: Record<string, string> = {
  bilibili: '哔哩哔哩',
  mp4: '视频直链',
  webdav: 'WebDAV',
  ftp: 'FTP',
  openlist: 'OpenList',
  smb: 'SMB',
  emby: 'Emby',
  jellyfin: 'Jellyfin',
  anime: '番剧源',
  kazumi: 'Kazumi',
  anich: 'AniCh',
  cms: '采集源',
  twitch: 'Twitch',
}

/** 卡片显示的媒体格式名 */
const FORMAT_LABELS: Record<string, string> = {
  mp4: 'MP4',
  hls: 'HLS',
  flv: 'FLV',
  dash: 'DASH',
  webm: 'WebM',
  mkv: 'MKV',
  mov: 'MOV',
  avi: 'AVI',
  wmv: 'WMV',
  ts: 'TS',
}

export function MovieListPanel({
  isHost,
  canManage = false,
}: MovieListPanelProps) {
  const { socket } = useSocket()
  const movies = useRoomStore((state) => state.movies)
  const currentMovieId = useRoomStore((state) => state.currentMovieId)
  const setCurrentMovieId = useRoomStore((state) => state.setCurrentMovieId)
  const roomId = useRoomStore((state) => state.roomId)
  const removeMovie = useRoomStore((state) => state.removeMovie)
  const updateMovie = useRoomStore((state) => state.updateMovie)
  const setPendingQualityChange = useRoomStore(
    (state) => state.setPendingQualityChange
  )
  const setViewerCliResolvedSource = useRoomStore(
    (state) => state.setViewerCliResolvedSource
  )
  const triggerViewerSourceReload = useRoomStore(
    (state) => state.triggerViewerSourceReload
  )
  const viewerCliResolvedSource = useRoomStore(
    (state) => state.viewerCliResolvedSource
  )
  const mode = useRoomStore((state) => state.mode)
  const autoContinueEnabled = useRoomStore((state) => state.autoContinueEnabled)
  const setAutoContinueEnabled = useRoomStore(
    (state) => state.setAutoContinueEnabled
  )
  const setMovies = useRoomStore((state) => state.setMovies)
  const reorderMovies = useRoomStore((state) => state.reorderMovies)
  const clearMovies = useRoomStore((state) => state.clearMovies)
  const [search, setSearch] = useState('')
  const [removingId, setRemovingId] = useState<number | null>(null)
  // 二次确认：再次点击才执行，3s 超时回退
  const [clearConfirming, setClearConfirming] = useState(false)
  const [clearingAll, setClearingAll] = useState(false)
  const [qualityLoadingId, setQualityLoadingId] = useState<number | null>(null)
  const [pageLoadingId, setPageLoadingId] = useState<number | null>(null)
  const isScreenShare = mode === 'screen-share'

  const [showListModal, setShowListModal] = useState(false)

  const filteredMovies = useMemo(() => {
    if (!search.trim()) return movies
    const keyword = search.trim().toLowerCase()
    return movies.filter((m) => m.title.toLowerCase().includes(keyword))
  }, [movies, search])

  const handlePlay = async (movieId: number) => {
    if (!isHost && !canManage) {
      message.info(t('没有影片管理权限'))
      return
    }
    if (!socket) {
      message.error(t('未连接房间'))
      return
    }
    const movie = movies.find((m) => m.id === movieId)
    // 爬虫直链带签名时效，播前重新解析并写回影片记录
    // 后端广播 movie-list，观众拿到新地址
    if (movie && needsCrawlerRefresh(movie)) {
      try {
        // 沿用已选清晰度，否则退回引擎默认档
        await refreshCrawlerMovie(
          roomId,
          movie,
          (movie.sourceMeta as CrawlerSourceMeta | undefined)?.quality
        )
      } catch (err) {
        message.error(
          err instanceof Error ? err.message : t('解析播放地址失败')
        )
        return
      }
    }
    socket.emit('play-movie', { roomId, movieId })
    setCurrentMovieId(movieId)
  }

  const handleRemove = async (movieId: number) => {
    if (!isHost && !canManage) {
      message.info(t('只有房主或房管可以删除影片'))
      return
    }
    if (!roomId) {
      message.error(t('未连接房间'))
      return
    }
    setRemovingId(movieId)
    try {
      await removeMovie(roomId, movieId)
      message.success(t('影片已删除'))
    } catch (err) {
      console.error('[MovieListPanel] remove movie error:', err)
      message.error(err instanceof Error ? err.message : t('删除影片失败'))
    } finally {
      setRemovingId(null)
    }
  }

  /** 清空全部影片（卡片与弹窗共用，服务端校验权限）；二次确认 3s 超时回退 */
  const handleClearAll = async () => {
    if (
      clearingAll ||
      removingId !== null ||
      movies.length === 0 ||
      isScreenShare
    )
      return
    if (!isHost && !canManage) {
      message.info(t('只有房主或房管可以移除影片'))
      return
    }
    if (!roomId) {
      message.error(t('未连接房间'))
      return
    }
    if (!clearConfirming) {
      setClearConfirming(true)
      window.setTimeout(() => setClearConfirming(false), 3000)
      return
    }
    setClearConfirming(false)
    setClearingAll(true)
    try {
      await clearMovies(roomId)
      setSearch('')
      message.success(t('已清空影片列表'))
    } catch (err) {
      console.error('[MovieListPanel] clear movies error:', err)
      message.error(err instanceof Error ? err.message : t('移除全部影片失败'))
    } finally {
      setClearingAll(false)
    }
  }

  /** 清空按钮：icon 为卡片图标态，text 为弹窗文字态；确认态由 handleClearAll 管理 */
  const renderClearButton = (style: 'icon' | 'text' = 'text') => {
    if (!((isHost || canManage) && !isScreenShare)) return null
    if (style === 'icon') {
      const disabled =
        clearingAll || movies.length === 0 || removingId !== null || !roomId
      const label = clearConfirming
        ? t('确认清空？再次点击执行')
        : t('清空房间影片列表，包括搜索隐藏的影片')
      return (
        <button
          type="button"
          onClick={handleClearAll}
          disabled={disabled}
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]',
            disabled && 'cursor-not-allowed opacity-40'
          )}
          style={{
            color: clearConfirming
              ? 'var(--md-sys-color-error)'
              : 'var(--md-sys-color-on-surface-variant)',
          }}
          title={label}
          aria-label={label}
          aria-pressed={clearConfirming}
        >
          {clearingAll ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Trash2 className="h-3.5 w-3.5" />
          )}
        </button>
      )
    }
    return (
      <Button
        size="sm"
        variant={clearConfirming ? 'danger' : 'secondary'}
        icon={<Trash2 className="h-3.5 w-3.5" />}
        onClick={handleClearAll}
        loading={clearingAll}
        disabled={movies.length === 0 || removingId !== null || !roomId}
        title={t('清空房间影片列表，包括搜索隐藏的影片')}
      >
        {clearingAll
          ? t('清空中…')
          : clearConfirming
            ? t('确认清空？')
            : t('一键清除')}
      </Button>
    )
  }

  const handleQualityChange = async (movie: Movie, value: string) => {
    if (!isHost || isScreenShare || !roomId) return
    const qn = Number(value)
    if (!Number.isFinite(qn) || qn === movie.currentQn) return

    // cliOnly 影片必须走 CLI，未连接时拦截切清晰度
    if (movie.cliOnly === true && !getActiveCliProxyUrl()) {
      message.error(
        t('该影片已开启「仅允许CLI模式」：请安装并连接 ZViewer CLI 后操作')
      )
      return
    }

    // HDR 档需 HEVC Main10；本机 MSE 不支持时拦截，避免切过去黑屏
    if (isHdrQn(qn) && getHdrSupport() === 'none') {
      message.warning(hdrUnsupportedMessage())
      return
    }

    // 直播每档对应独立签名地址，不走点播的 playurl / DASH / CLI 解析
    if (extractLiveRoomId(movie.url) > 0) {
      setQualityLoadingId(movie.id)
      try {
        const live = await resolveBilibiliLive(movie.url, {
          qn,
          movieId: movie.id,
        })
        if (live.liveStatus !== 1 || !live.videoUrl) {
          throw new Error(t('主播当前未开播，请开播后再播放'))
        }
        // 上游可能降级档位，currentQn 是实际值，据此提示用户
        if (live.currentQn !== qn) {
          const actual = live.qualities.find((q) => q.id === live.currentQn)
          message.info(
            t('B站已将清晰度降级为 {{q}}（该档位需登录或更高权限）', {
              q: actual?.label ?? String(live.currentQn),
            })
          )
        }
        await updateMovie(roomId, movie.id, {
          format: live.format,
          duration: 0,
          currentQn: live.currentQn,
          acceptQuality: live.qualities,
        })
        if (movie.id === currentMovieId) {
          setPendingQualityChange({
            movieId: movie.id,
            resolved: {
              title: live.title,
              videoUrl: live.videoUrl,
              format: live.format,
              duration: 0,
              currentQn: live.currentQn,
              acceptQuality: live.qualities,
              isLive: true,
              roomId: live.roomId,
              uname: live.uname,
              cover: live.cover,
              liveStatus: live.liveStatus,
              expiresAt: live.expiresAt,
              resolvedUrl: live.resolvedUrl,
            },
          })
        }
      } catch (err) {
        console.error('[MovieListPanel] live quality change error:', err)
        message.error(err instanceof Error ? err.message : t('切换清晰度失败'))
      } finally {
        setQualityLoadingId(null)
      }
      return
    }

    setQualityLoadingId(movie.id)
    try {
      // cliOnly 强制走 CLI 分支（未连接已在上方拦截）
      const { proxyUrl } = resolveBilibiliCliProxyDecision(movie)
      let resolved: ResolvedSource

      if (proxyUrl) {
        // CLI 代理解析强制 DASH，不降级 MP4
        // PGC 按 epId 走 CLI 番剧解析
        const bangumiId = extractBangumiId(movie.url)
        if (bangumiId?.epId) {
          resolved = await resolveBangumiViaCli(
            proxyUrl,
            bangumiId.epId,
            movie.cid,
            qn,
            false,
            true
          )
        } else {
          const bvid = extractBvid(movie.url)
          if (bvid) {
            resolved = await resolveBilibiliViaCli(
              proxyUrl,
              bvid,
              movie.cid,
              qn,
              false,
              true,
              movie.currentPage
            )
          } else {
            throw new Error(t('无法提取 BV 号或 cid，无法使用 CLI 代理'))
          }
        }
      } else {
        // CLI 未启用按影片偏好；已启用未连接时 getEffectivePreferMp4 返回 true 回退 MP4
        // 服务端以房主 Cookie 解析
        resolved = await resolveBilibiliWithOptions(movie.url, qn, undefined, {
          preferMp4: getEffectivePreferMp4(movie.id),
          movieId: movie.id,
          // 多 P 切档保持当前分 P（PGC 优先按 cid 定位目标集）
          page: movie.currentPage,
          cid: movie.cid,
        })
      }
      await updateMovie(roomId, movie.id, {
        audioUrl: resolved.audioUrl,
        format: resolved.format,
        videoCodec: resolved.videoCodec,
        audioCodec: resolved.audioCodec,
        duration: resolved.duration,
        cid: resolved.cid,
        currentQn: resolved.currentQn,
        acceptQuality: resolved.acceptQuality,
      })
      if (movie.id === currentMovieId) {
        setPendingQualityChange({ movieId: movie.id, resolved })
      }
    } catch (err) {
      console.error('[MovieListPanel] change quality error:', err)
      message.error(err instanceof Error ? err.message : t('切换清晰度失败'))
    } finally {
      setQualityLoadingId(null)
    }
  }

  /** 观众端 CLI 切清晰度：用观众 Cookie 解析覆盖本地源，不写影片列表也不广播 */
  const handleViewerQualityChange = async (movie: Movie, value: string) => {
    if (isHost || isScreenShare) return
    // 直播清晰度由房主统一设置：观众各自切档会与房主广播互相覆盖
    if (extractLiveRoomId(movie.url) > 0) {
      message.info(t('直播清晰度由房主统一设置'))
      return
    }
    const qn = Number(value)
    if (!Number.isFinite(qn) || qn === movie.currentQn) return

    const proxyUrl = getActiveCliProxyUrl()
    if (!proxyUrl) {
      message.error(t('CLI 代理未连接'))
      return
    }

    // PGC 按 epId 走 CLI 番剧解析
    const bangumiId = extractBangumiId(movie.url)
    const bvid = extractBvid(movie.url)
    if (!bangumiId?.epId && !bvid) {
      message.error(t('无法解析该 B站 影片'))
      return
    }

    setQualityLoadingId(movie.id)
    try {
      const resolved = bangumiId?.epId
        ? await resolveBangumiViaCli(
            proxyUrl,
            bangumiId.epId,
            movie.cid,
            qn,
            false,
            true
          )
        : await resolveBilibiliViaCli(
            proxyUrl,
            bvid!,
            movie.cid,
            qn,
            false,
            true,
            movie.currentPage
          )
      setViewerCliResolvedSource({ movieId: movie.id, resolved })
      if (movie.id === currentMovieId) {
        triggerViewerSourceReload()
      }
    } catch (err) {
      console.error('[MovieListPanel] viewer change quality error:', err)
      message.error(
        err instanceof Error ? err.message : t('CLI 切换清晰度失败')
      )
    } finally {
      setQualityLoadingId(null)
    }
  }

  /** 切换分P：每集有独立 cid/m4s，按对应 cid 重新请求 playurl 并更新影片 */
  const handlePageChange = async (movie: Movie, value: string) => {
    if (!isHost || isScreenShare || !roomId) return
    const page = Number(value)
    if (!Number.isFinite(page) || page === movie.currentPage) return

    // cliOnly 影片必须走 CLI，未连接时拦截切分P
    if (movie.cliOnly === true && !getActiveCliProxyUrl()) {
      message.error(
        t('该影片已开启「仅允许CLI模式」：请安装并连接 ZViewer CLI 后操作')
      )
      return
    }

    // Emby/Jellyfin 切集：按 itemId 重新解析并更新 movie.path
    // 代理模式 url 保持 stream 语义（每次实时读 path）；直链模式换新集直链
    if (movie.sourceType === 'emby' || movie.sourceType === 'jellyfin') {
      const targetPage = movie.pages?.find((p) => p.page === page)
      if (!targetPage?.path || !targetPage.mountId) return
      setPageLoadingId(movie.id)
      try {
        const resolveFn =
          movie.sourceType === 'emby' ? resolveEmby : resolveJellyfin
        const resolved = await resolveFn(targetPage.mountId, targetPage.path)
        await updateMovie(roomId, movie.id, {
          path: targetPage.path,
          url: movie.directLink
            ? (resolved.directUrl ?? resolved.videoUrl)
            : `/api/${movie.sourceType}/stream?movieId=${movie.id}&ep=${page}`,
          format: resolved.format,
          duration: resolved.duration,
          currentPage: page,
        })
      } catch (err) {
        console.error('[MovieListPanel] change emby episode error:', err)
        message.error(err instanceof Error ? err.message : t('切换分集失败'))
      } finally {
        setPageLoadingId(null)
      }
      return
    }

    setPageLoadingId(movie.id)
    try {
      // cliOnly 强制走 CLI 分支（未连接已在上方拦截）
      const { proxyUrl } = resolveBilibiliCliProxyDecision(movie)
      const targetPage = movie.pages?.find((p) => p.page === page)
      let resolved: ResolvedSource

      // PGC 分集按 epId 重解析，不能靠 page 序号定位；须同步更新 movie.url，
      // 否则后续切清晰度仍解析旧集
      if (targetPage?.epId) {
        const epUrl = `https://www.bilibili.com/bangumi/play/ep${targetPage.epId}`
        if (proxyUrl) {
          resolved = await resolveBangumiViaCli(
            proxyUrl,
            targetPage.epId,
            targetPage.cid,
            movie.currentQn,
            false,
            true
          )
        } else {
          resolved = await resolveBilibiliWithOptions(
            epUrl,
            movie.currentQn,
            undefined,
            {
              preferMp4: getEffectivePreferMp4(movie.id),
              movieId: movie.id,
            }
          )
        }
        await updateMovie(roomId, movie.id, {
          url: resolved.resolvedUrl || epUrl,
          audioUrl: resolved.audioUrl,
          format: resolved.format,
          videoCodec: resolved.videoCodec,
          audioCodec: resolved.audioCodec,
          duration: resolved.duration,
          cid: resolved.cid,
          currentQn: resolved.currentQn,
          acceptQuality: resolved.acceptQuality,
          currentPage: resolved.currentPage ?? page,
        })
        if (resolved.preview) {
          message.info(
            t(
              '该集为会员专享，当前为试看片段（约 {{value}} 分钟），使用大会员账号后可看完整内容',
              { value: Math.round((resolved.duration || 0) / 60) }
            )
          )
        }
        if (movie.id === currentMovieId) {
          setPendingQualityChange({ movieId: movie.id, resolved })
        }
        return
      }

      if (proxyUrl && targetPage) {
        // CLI 代理解析目标分P，强制 DASH，不降级 MP4
        const bvid = extractBvid(movie.url)
        if (bvid && targetPage.cid) {
          resolved = await resolveBilibiliViaCli(
            proxyUrl,
            bvid,
            targetPage.cid,
            movie.currentQn,
            false,
            true
          )
        } else {
          throw new Error(t('无法提取 BV 号或 cid，无法使用 CLI 代理'))
        }
      } else {
        // CLI 未启用按影片偏好；已启用未连接时 getEffectivePreferMp4 返回 true 回退 MP4
        // 服务端以房主 Cookie 解析
        resolved = await resolveBilibiliWithOptions(
          movie.url,
          movie.currentQn,
          undefined,
          {
            preferMp4: getEffectivePreferMp4(movie.id),
            movieId: movie.id,
            page,
          }
        )
      }
      await updateMovie(roomId, movie.id, {
        audioUrl: resolved.audioUrl,
        format: resolved.format,
        videoCodec: resolved.videoCodec,
        audioCodec: resolved.audioCodec,
        duration: resolved.duration,
        cid: resolved.cid,
        currentQn: resolved.currentQn,
        acceptQuality: resolved.acceptQuality,
        currentPage: resolved.currentPage ?? page,
      })
      if (movie.id === currentMovieId) {
        setPendingQualityChange({ movieId: movie.id, resolved })
      }
    } catch (err) {
      console.error('[MovieListPanel] change page error:', err)
      message.error(err instanceof Error ? err.message : t('切换分P失败'))
    } finally {
      setPageLoadingId(null)
    }
  }

  // 拖拽实时预览，dragEnd 提交；用 getState 读最新顺序避免闭包过期
  const [dragId, setDragId] = useState<number | null>(null)
  const canReorder = isHost && !isScreenShare && search.trim() === ''

  const handleDragStart = (e: React.DragEvent, movieId: number) => {
    setDragId(movieId)
    e.dataTransfer.effectAllowed = 'move'
    // Firefox 需要 setData 才会进入拖拽
    e.dataTransfer.setData('text/plain', String(movieId))
  }

  const handleDragOverCard = (e: React.DragEvent, targetId: number) => {
    if (dragId == null || targetId === dragId) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const state = useRoomStore.getState()
    const list = [...state.movies]
    const fromIdx = list.findIndex((m) => m.id === dragId)
    const toIdx = list.findIndex((m) => m.id === targetId)
    if (fromIdx === -1 || toIdx === -1) return
    const [moved] = list.splice(fromIdx, 1)
    list.splice(toIdx, 0, moved)
    setMovies(list)
  }

  const handleDragEndCard = () => {
    if (dragId != null) {
      const ids = useRoomStore.getState().movies.map((m) => m.id)
      void reorderMovies(roomId, ids)
    }
    setDragId(null)
  }

  // 侧边卡片与展开弹窗共用；拖拽排序仅在弹窗启用
  const renderMovieList = (draggable: boolean) => (
    <>
      {isScreenShare && (
        <div
          className="flex items-center gap-2 rounded-[var(--md-sys-shape-corner)] p-2"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-secondary-container) calc(var(--glass-strength) * 100%), transparent)',
          }}
        >
          <Monitor
            className="h-4 w-4 flex-shrink-0"
            style={{ color: 'var(--md-sys-color-secondary)' }}
          />
          <Paragraph type="secondary" className="m-0 text-xs">
            {t('当前为远程共享模式，影片播放已暂停')}
          </Paragraph>
        </div>
      )}

      {/* 搜索框仅在弹窗中显示 */}

      {/* 影片列表滚动区：右侧 scrollbar-gutter:stable 占 10px，
          pl-2.5 补左侧 10px，使卡片左右距面板边缘一致
      */}
      <div className="movie-list-scroll min-h-[120px] min-w-0 flex-1 overflow-y-auto rounded-[var(--md-sys-shape-corner)] pl-2.5">
        {filteredMovies.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <div
              className="flex h-10 w-10 items-center justify-center rounded-full"
              style={{
                backgroundColor: 'var(--glass-bg)',
              }}
            >
              <Film
                className="h-5 w-5 opacity-40"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              />
            </div>
            <Paragraph type="secondary" className="m-0 text-xs">
              {search ? t('未找到匹配的影片') : t('暂无影片，请在右侧添加')}
            </Paragraph>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          {filteredMovies.map((movie, idx) => {
            const isActive = movie.id === currentMovieId
            return (
              <div
                key={movie.id}
                draggable={draggable && canReorder}
                onDragStart={(e) => handleDragStart(e, movie.id)}
                onDragOver={(e) => handleDragOverCard(e, movie.id)}
                onDrop={(e) => e.preventDefault()}
                onDragEnd={handleDragEndCard}
                className={cn(
                  'zen-item-enter rounded-[var(--md-sys-shape-corner)] border p-2.5 transition-all',
                  dragId === movie.id && 'opacity-40',
                  isActive
                    ? 'border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-primary-container)] shadow-md'
                    : 'glass border-transparent hover:-translate-y-0.5 hover:border-[var(--md-sys-color-outline-variant)] hover:shadow-md'
                )}
                style={
                  {
                    '--item-delay': `${idx * 50}ms`,
                  } as React.CSSProperties
                }
              >
                <div
                  draggable={false}
                  className={cn(
                    'grid items-center gap-2',
                    isHost || canManage
                      ? 'grid-cols-[auto_minmax(0,1fr)_auto_auto]'
                      : 'grid-cols-[auto_minmax(0,1fr)]'
                  )}
                >
                  <div
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-secondary-container)',
                      color: 'var(--md-sys-color-on-secondary-container)',
                    }}
                  >
                    <Film className="h-3 w-3" />
                  </div>
                  <div className="min-w-0 overflow-hidden">
                    <Paragraph
                      className="m-0 truncate text-xs font-medium"
                      title={movie.title}
                    >
                      {movie.title}
                    </Paragraph>
                    <div className="mt-1 flex items-center gap-1.5">
                      <Tag
                        color="primary"
                        className="inline-flex min-w-0 max-w-full truncate"
                      >
                        {movie.sourceType === 'mp4' && movie.format
                          ? FORMAT_LABELS[movie.format] ||
                            movie.format.toUpperCase()
                          : SOURCE_LABELS[movie.sourceType] || movie.sourceType}
                      </Tag>
                      {(extractLiveRoomId(movie.url) > 0 ||
                        isTwitchLiveUrl(movie.url)) && (
                        <Tag
                          className="inline-flex items-center gap-1"
                          style={{
                            backgroundColor:
                              'color-mix(in srgb, var(--md-sys-color-error-container) calc(var(--glass-strength) * 100%), transparent)',
                            color: 'var(--md-sys-color-on-error-container)',
                          }}
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-current" />
                          {t('直播')}
                        </Tag>
                      )}
                      {movie.pages && movie.pages.length > 1 && (
                        <Tag
                          className="inline-flex items-center gap-1"
                          style={{
                            backgroundColor:
                              'color-mix(in srgb, var(--md-sys-color-tertiary-container) calc(var(--glass-strength) * 100%), transparent)',
                            color: 'var(--md-sys-color-on-tertiary-container)',
                          }}
                        >
                          <ListVideo className="h-2.5 w-2.5" />
                          {movie.sourceType === 'bilibili' ? 'P' : ''}
                          {movie.currentPage ?? 1}/{movie.pages.length}
                        </Tag>
                      )}
                    </div>
                    {movie.sourceType === 'bilibili' &&
                      movie.acceptQuality &&
                      movie.acceptQuality.length > 0 && (
                        <BilibiliQualitySelect
                          movie={movie}
                          isHost={isHost}
                          isScreenShare={isScreenShare}
                          qualityLoadingId={qualityLoadingId}
                          selectedQn={
                            viewerCliResolvedSource?.movieId === movie.id
                              ? viewerCliResolvedSource.resolved.currentQn
                              : undefined
                          }
                          onChange={(value) =>
                            isHost
                              ? handleQualityChange(movie, value)
                              : handleViewerQualityChange(movie, value)
                          }
                        />
                      )}
                    {isHost &&
                      (movie.sourceType === 'bilibili' ||
                        movie.sourceType === 'emby' ||
                        movie.sourceType === 'jellyfin') &&
                      movie.pages &&
                      movie.pages.length > 1 && (
                        <Select
                          className="mt-1.5"
                          size="sm"
                          value={String(movie.currentPage ?? 1)}
                          options={movie.pages.map((p) => ({
                            label:
                              movie.sourceType === 'bilibili'
                                ? `P${p.page} ${p.part}${
                                    p.badge ? ` · ${p.badge}` : ''
                                  }`
                                : p.part,
                            value: String(p.page),
                          }))}
                          disabled={
                            !isHost ||
                            isScreenShare ||
                            pageLoadingId === movie.id
                          }
                          onChange={(value) => handlePageChange(movie, value)}
                        />
                      )}
                    {isHost &&
                      !isScreenShare &&
                      (movie.sourceType === 'emby' ||
                        movie.sourceType === 'jellyfin') && (
                        <EmbyVersionSelect
                          movie={movie}
                          api={
                            movie.sourceType === 'emby' ? 'emby' : 'jellyfin'
                          }
                        />
                      )}
                    {/* AniCh 线路选择：同一集可切换上游不同片源线路 */}
                    {isHost &&
                      !isScreenShare &&
                      movie.sourceType === 'anich' && (
                        <AnichLineSelect movieId={movie.id} />
                      )}
                  </div>
                  {(isHost || canManage) && (
                    <Button
                      variant={isActive ? 'primary' : 'secondary'}
                      size="sm"
                      className="h-7 flex-shrink-0 px-2"
                      icon={<Play className="h-3.5 w-3.5" />}
                      onClick={() => void handlePlay(movie.id)}
                      disabled={(!isHost && !canManage) || isScreenShare}
                      title={
                        isScreenShare
                          ? t('远程共享模式下不可播放')
                          : isHost || canManage
                            ? t('播放')
                            : t('没有影片切换权限')
                      }
                    />
                  )}
                  {(isHost || canManage) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 flex-shrink-0 px-2"
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      onClick={() => handleRemove(movie.id)}
                      loading={removingId === movie.id}
                      disabled={(!isHost && !canManage) || isScreenShare}
                      title={
                        isScreenShare
                          ? t('远程共享模式下不可删除')
                          : isHost || canManage
                            ? t('删除')
                            : t('没有影片删除权限')
                      }
                    />
                  )}
                </div>
                {/* B站解析设置：点播为解析偏好（MP4/DASH/CLI/缓冲），
                    直播仅「播放线路」一项（CLI / 中转） */}
                {movie.sourceType === 'bilibili' &&
                  !isScreenShare &&
                  (extractLiveRoomId(movie.url) > 0 ? (
                    <LiveRouteSettings
                      movieId={movie.id}
                      isHost={isHost}
                      sourceType="bilibili"
                    />
                  ) : (
                    <BilibiliParseSettings movieId={movie.id} isHost={isHost} />
                  ))}
                {/* Twitch 直播与 B站 直播共用同一套「播放线路」面板：
                    serverProxy=false 表示各端本地 CLI 直连 */}
                {movie.sourceType === 'twitch' && !isScreenShare && (
                  <LiveRouteSettings
                    movieId={movie.id}
                    isHost={isHost}
                    sourceType="twitch"
                  />
                )}
                {/* 影片级运行开关：服务器中转 / 浏览器转码 */}
                {movie.sourceType !== 'bilibili' &&
                  movie.sourceType !== 'twitch' &&
                  !isScreenShare && (
                    <MovieRuntimeSettings movieId={movie.id} isHost={isHost} />
                  )}
              </div>
            )
          })}
        </div>
      </div>
    </>
  )

  return (
    <div className="glass-card zen-card flex h-full min-w-0 flex-col overflow-hidden rounded-[var(--md-sys-shape-corner)]">
      {/* 卡片头部：标题、影片数与操作按钮 */}
      <div className="flex items-center gap-2.5 border-b border-[var(--glass-border)] px-4 py-3">
        <div
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)]"
          style={{
            backgroundColor: 'var(--md-sys-color-primary-container)',
          }}
        >
          <Film
            className="h-4 w-4"
            style={{ color: 'var(--md-sys-color-on-primary-container)' }}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <Text className="text-sm font-semibold leading-tight">
            {t('影片列表')}
          </Text>
          <Text
            type="secondary"
            className="text-[10px] uppercase tracking-wide"
          >
            {t('{{length}} 部影片', { length: filteredMovies.length })}
          </Text>
        </div>
        {isHost && !isScreenShare && (
          <button
            type="button"
            onClick={() => setAutoContinueEnabled(!autoContinueEnabled)}
            className={cn(
              'flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]',
              autoContinueEnabled &&
                'bg-[var(--md-sys-color-secondary-container)]'
            )}
            style={{
              color: autoContinueEnabled
                ? 'var(--md-sys-color-primary)'
                : 'var(--md-sys-color-on-surface-variant)',
            }}
            title={
              autoContinueEnabled
                ? t(
                    '自动连播已开启：播完当前影片后自动播放列表下一部，到末尾停止'
                  )
                : t('自动连播已关闭：开启后播完当前影片自动播放列表下一部')
            }
            aria-label={t('自动连播')}
            aria-pressed={autoContinueEnabled}
          >
            <Repeat className="h-3.5 w-3.5" />
          </button>
        )}
        {renderClearButton('icon')}
        <button
          type="button"
          onClick={() => setShowListModal(true)}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)] transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          title={t('展开查看完整影片列表')}
          aria-label={t('展开查看完整影片列表')}
        >
          <Maximize className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 左右各留 12px：外层 px-0.5(2px) + 内层 pl-2.5(10px) */}
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-0.5 py-3">
        {renderMovieList(false)}
      </div>

      {/* 完整列表弹窗：搜索过滤、自动连播、拖拽排序
          尺寸与 openlist 目录统一（max-w-4xl，总高 624px） */}
      <Modal
        open={showListModal}
        onClose={() => setShowListModal(false)}
        title={t('影片列表 ({{length}} 部)', { length: movies.length })}
        className="max-w-4xl"
        fullscreenable
      >
        <div className="flex h-[532px] flex-col gap-2.5 overflow-hidden">
          <div className="flex items-center gap-2.5">
            <Input
              size="sm"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('搜索影片…')}
              className="min-w-0 flex-1 px-2.5"
            />
            {renderClearButton('text')}
            {isHost && !isScreenShare && (
              <Switch
                label={t('自动连播')}
                checked={autoContinueEnabled}
                onChange={(e) => setAutoContinueEnabled(e.target.checked)}
              />
            )}
          </div>
          {canReorder && (
            <Text type="secondary" className="text-[10px]">
              {t('拖拽影片卡片可调整播放顺序')}
            </Text>
          )}
          {renderMovieList(true)}
        </div>
      </Modal>
    </div>
  )
}

/** B站清晰度选择器：按影片订阅解析偏好，MP4/DASH 切换时即时更新禁用态 */
interface BilibiliQualitySelectProps {
  movie: Movie
  isHost: boolean
  isScreenShare: boolean
  qualityLoadingId: number | null
  selectedQn?: number
  onChange: (value: string) => void
}

function BilibiliQualitySelect({
  movie,
  isHost,
  isScreenShare,
  qualityLoadingId,
  selectedQn,
  onChange,
}: BilibiliQualitySelectProps) {
  // 订阅解析偏好，MP4/DASH 切换后即时更新禁用态
  const parsePrefs = useBilibiliParsePreferences(movie.id)

  // 观众端切清晰度需本地 CLI 在线
  const cliAgentAvailable = useCliAgentStore(
    (s) => s.localOnline && s.agents.length > 0
  )

  // CLI 未连接时强制 MP4，清晰度选择随之禁用
  // 直播无 DASH/MP4 之分，每档是独立流地址，不受此约束
  const isLiveRoom = extractLiveRoomId(movie.url) > 0
  const effectivePreferMp4 = !isLiveRoom && getEffectivePreferMp4(movie.id)

  if (!isHost && !parsePrefs.cliEnabled) {
    return null
  }

  const canChangeQuality =
    isHost || (parsePrefs.cliEnabled && cliAgentAvailable)

  // 本机不支持的 HDR 档加后缀标注，选中时拦截
  const hdrLabel = hdrUnsupportedLabel()

  return (
    <>
      <Select
        className="mt-1.5"
        size="sm"
        value={String(
          selectedQn ?? movie.currentQn ?? movie.acceptQuality[0]?.id
        )}
        options={movie.acceptQuality.map((q) => {
          const base = q.resolution ? `${q.label} · ${q.resolution}` : q.label
          return {
            label: hdrLabel && isHdrQn(q.id) ? `${base}（${hdrLabel}）` : base,
            value: String(q.id),
          }
        })}
        disabled={
          !canChangeQuality ||
          isScreenShare ||
          qualityLoadingId === movie.id ||
          effectivePreferMp4
        }
        onChange={onChange}
      />
      {effectivePreferMp4 && (
        <Paragraph className="m-0 mt-1 text-[10px] leading-tight opacity-60">
          {t('MP4 最高 720P，DASH 与 CLI 模式才能获取高画质')}
        </Paragraph>
      )}
    </>
  )
}

/**
 * Emby/Jellyfin 多版本选择器：首次点开懒加载版本列表，选中后重新解析并更新影片
 * 代理模式 url 为 stream 端点（观众可访问）；直链模式用带 MediaSourceId 的直链
 * 房主端 url 变化会自动重载并广播观众
 */
interface EmbyVersionSelectProps {
  movie: Movie
  api: 'emby' | 'jellyfin'
}

function EmbyVersionSelect({ movie, api }: EmbyVersionSelectProps) {
  const roomId = useRoomStore((s) => s.roomId)
  const [versions, setVersions] = useState<EmbyVersionInfo[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)

  // 首次点开才请求版本列表，避免列表里每部影片都打 API
  const ensureLoaded = () => {
    if (versions || loading || loadFailed) return
    setLoading(true)
    getEmbyApiMovieSource(api, movie.id)
      .then((data) => setVersions(data.versions))
      .catch((err) => {
        console.error('[MovieListPanel] load emby versions error:', err)
        setLoadFailed(true)
      })
      .finally(() => setLoading(false))
  }

  const currentId = selectedId ?? versions?.[0]?.id ?? ''

  const handleChange = async (value: string) => {
    if (!roomId || switching || value === currentId) return
    // 版本列表尚未加载完成时的占位项，不可选择
    if (value === '__loading__') return
    setSwitching(true)
    try {
      const data = await getEmbyApiMovieSource(api, movie.id, value)
      // 代理模式用 stream url（观众可访问）；直链模式用带 MediaSourceId 的直链
      // 音轨不兼容时 format 变为 hls，触发服务端转码
      const nextUrl = movie.directLink
        ? data.directUrl || data.streamUrl || data.videoUrl
        : data.streamUrl || data.videoUrl
      await useRoomStore.getState().updateMovie(roomId, movie.id, {
        url: nextUrl,
        format: data.format,
        ...(data.audioCodec ? { audioCodec: data.audioCodec } : {}),
        ...(data.duration ? { duration: data.duration } : {}),
      })
      setSelectedId(value)
      message.success(t('已切换清晰度'))
    } catch (err) {
      console.error('[MovieListPanel] change emby version error:', err)
      message.error(err instanceof Error ? err.message : t('切换清晰度失败'))
    } finally {
      setSwitching(false)
    }
  }

  if (loadFailed) return null
  // 单版本影片不渲染选择框（multiVersion=false 或加载后仅 1 个版本）
  if (movie.multiVersion === false) return null
  if (versions && versions.length <= 1) return null

  return (
    <div onClickCapture={ensureLoaded}>
      <Select
        className="mt-1.5"
        size="sm"
        value={currentId}
        placeholder={loading ? t('加载清晰度...') : t('选择清晰度')}
        options={
          versions && versions.length > 0
            ? versions.map((v) => ({ label: v.label, value: v.id }))
            : [
                {
                  label: loading ? t('加载中...') : t('点击加载清晰度'),
                  value: '__loading__',
                },
              ]
        }
        disabled={switching}
        onChange={handleChange}
        aria-label={t('切换影片清晰度版本')}
      />
    </div>
  )
}
