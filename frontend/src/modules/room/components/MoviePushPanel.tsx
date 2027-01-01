import { useCallback, useEffect, useState } from 'react'
import {
  QrCode,
  LogOut,
  FileVideo,
  User,
  Plus,
  Crown,
  ListVideo,
  Search,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Dropdown } from '@/components/ui/Dropdown'
import { Text, Paragraph } from '@/components/ui/Typography'
import { Modal } from '@/components/ui/Modal'
import { Tag } from '@/components/ui/Tag'
import { formatDuration } from '@/lib/utils'
import { hdrUnsupportedLabel, isHdrQn } from '@/modules/player/hdr-capability'

import { message } from '@/components/ui/message'
import { useRoomStore } from '@/store/roomStore'
import { AniSubsSelector } from '@/modules/anisubs/AniSubsSelector'
import {
  resolveAniSubsEpisode,
  buildAniSubsProxyUrl,
  type AniSubsEpisode,
} from '@/modules/anisubs'
import { KazumiSelector } from '@/modules/kazumi/KazumiSelector'
import {
  resolveKazumiEpisode,
  buildKazumiProxyUrl,
  type KazumiEpisode,
} from '@/modules/kazumi'
import { AnichSelector } from '@/modules/anich/AnichSelector'
import { syncAutoAnichDanmaku } from '@/modules/anich/autoDanmaku'
import {
  resolveAnichEpisode,
  buildAnichProxyUrl,
  type AnichEpisode,
} from '@/modules/anich'
import { CmsSelector } from '@/modules/cms/CmsSelector'
import { HghubSelector } from '@/modules/hghub/HghubSelector'
import {
  resolveHghubEpisode,
  buildHghubProxyUrl,
  type HghubPlaybackParams,
} from '@/modules/hghub'
import { resolveCmsEpisode, buildCmsProxyUrl } from '@/modules/cms/api'
import type { CmsSourceMeta, CmsPlaybackParams } from '@/modules/cms/types'
import type { AnimeEpisodeSelection } from '@/modules/anime-browser'
import {
  buildBilibiliImageProxyUrl,
  getBilibiliLoginStatus,
  getBilibiliUserInfo,
  type BilibiliUserInfo,
  type FTPParams,
} from '@/modules/movie-source/resolveSource'
import { useBilibiliQrLogin } from '@/modules/bilibili/useBilibiliQrLogin'
import { BiliSearchModal } from './BiliSearchModal'
import { TwitchSearchModal } from './TwitchSearchModal'
import { CrawlerSearchModal } from './CrawlerSearchModal'
import {
  resolveOpenList,
  fetchOpenListDirectUrl,
} from '@/modules/openlist/openlistApi'
import { isInternalOpenListServer } from '@/modules/openlist/isInternal'
import OpenListBrowser from '@/modules/openlist/OpenListBrowser'
import {
  resolveEmby,
  browseEmbyMount,
  buildEmbyImageUrl,
  parseEpisodeFromFilePath,
} from '@/modules/emby/embyApi'
import type { EmbyDirectoryEntry } from '@/modules/emby/types'
import {
  resolveJellyfin,
  browseJellyfinMount,
} from '@/modules/jellyfin/jellyfinApi'
import { resolveWebDAV, fetchWebDAVDirectUrl } from '@/modules/webdav/webdavApi'
import MountBrowser from '@/modules/mounts/MountBrowser'
import WebDAVBrowser from '@/modules/webdav/WebDAVBrowser'
import { resolveFTP as resolveFTPNew } from '@/modules/ftp/ftpApi'
import ServerFilesBrowser from '@/modules/server-files/ServerFilesBrowser'
import {
  resolveServerFile,
  buildServerFileProxyUrl,
} from '@/modules/server-files/serverFilesApi'
import type { MediaFormat } from '@/lib/mediaFormat'
import {
  fetchAllMounts,
  type UnionMount,
  type MountType,
} from '@/modules/mounts'
import { useAuthStore } from '@/store/authStore'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import { cn } from '@/lib/utils'
import {
  BilibiliSourceForm,
  FtpSourceForm,
  MediaServerSourceForm,
  Mp4SourceForm,
  PathMountSourceForm,
  ServerFilesSourceForm,
  SourceActionButton,
  SourceHint,
  TwitchSourceForm,
  normalizeMountPath,
  type SourceType,
} from './source-forms'
import {
  ALL_SOURCE_OPTIONS,
  BETA_ONLY_OPTIONS,
  CRAWLER_SEARCH_VALUE,
  CRAWL_GROUP_SOURCES,
  CRAWL_LIBRARY_OPTIONS,
  CRAWL_LIBRARY_SOURCES,
  crawlLibraryOf,
  type CrawlLibrary,
} from './moviePushSources'

import { useBilibiliResolve } from './useBilibiliResolve'
import {
  addBilibiliMovie,
  addFtpMovie,
  addMediaServerMovie,
  addMp4Movie,
  addPathMountMovie,
  addServerFilesMovie,
  addTwitchMovie,
  extractTitleFromUrl,
  type SubmitMovieContext,
} from './movie-submit'
import { Switch } from '@/components/ui/Switch'
import { t } from '@/i18n'

interface MoviePushPanelProps {
  isHost: boolean
}

export function MoviePushPanel({ isHost }: MoviePushPanelProps) {
  const userRole = useAuthStore((state) => state.user?.role)
  const { betaFeaturesEnabled, fetchSettings } = useSystemSettingsStore()
  const addMovieStore = useRoomStore((state) => state.addMovie)
  const fetchMovies = useRoomStore((state) => state.fetchMovies)
  const setPendingPreviewPlay = useRoomStore(
    (state) => state.setPendingPreviewPlay
  )
  const roomId = useRoomStore((state) => state.roomId)
  const [sourceType, setSourceType] = useState<SourceType>('bilibili')
  const [url, setUrl] = useState('')
  const [loading, setLoading] = useState(false)
  // playsvideo 影片级开关：默认关闭走原生直连（不兼容编码无声），MKV/DTS 等非常规格式才开启
  // 与系统级开关两级门控
  const [playsvideoEnabled, setPlaysvideoEnabled] = useState(false)
  // 包装 addMovie 统一注入 playsvideoEnabled，保持原调用签名
  // B站 源始终启用（解析结果原生可播，且保留失败回退）；其余源跟随面板开关
  const addMovie = useCallback(
    (
      _roomId: string,
      payload: Omit<Parameters<typeof addMovieStore>[1], 'playsvideoEnabled'>
    ) =>
      addMovieStore(_roomId, {
        ...payload,
        playsvideoEnabled:
          payload.source === 'bilibili' ? true : playsvideoEnabled,
      }),
    [addMovieStore, playsvideoEnabled]
  )
  // 推送面板展示 B站 后台解析进度
  const [resolveProgress, setResolveProgress] = useState<string>('')
  // B站 解析流程与状态收敛在专用 hook
  const {
    resolvedMovie,
    setResolvedMovie,
    resolvedViaCliRef,
    qualityLoading,
    showPageSelector,
    setShowPageSelector,
    pageSelectLoading,
    handleResolve,
    handleQualityChange,
    handlePageSelect,
  } = useBilibiliResolve({
    isHost,
    roomId,
    url,
    sourceType,
    setLoading,
    setResolveProgress,
  })

  const [webdav, setWebdav] = useState<{
    serverUrl: string
    path: string
  }>({
    serverUrl: '',
    path: '',
  })
  const [webdavDirectLink, setWebdavDirectLink] = useState(false)
  const [openlistDirectLink, setOpenlistDirectLink] = useState(false)
  // 数据源影片的媒体传输：false 直连源站，true 经服务器中转
  const [serverProxy, setServerProxy] = useState(false)
  const [embyDirectLink, setEmbyDirectLink] = useState(false)
  const [jellyfinDirectLink, setJellyfinDirectLink] = useState(false)
  const [ftp, setFtp] = useState<FTPParams>({
    serverUrl: '',
    path: '',
    port: 21,
    username: '',
    password: '',
  })
  const [openlist, setOpenlist] = useState<{
    serverUrl: string
    path: string
  }>({
    serverUrl: '',
    path: '',
  })
  // 内网 OpenList raw_url 浏览器无法直连，强制走服务器转发
  const isOpenlistInternal = isInternalOpenListServer(openlist.serverUrl)
  // 内网 WebDAV 服务器浏览器无法直连，强制走服务器转发
  const isWebdavInternal = isInternalOpenListServer(webdav.serverUrl)

  const [mounts, setMounts] = useState<UnionMount[]>([])
  const [selectedMountId, setSelectedMountId] = useState<string>('')
  const [browsingMount, setBrowsingMount] = useState<UnionMount | null>(null)

  const [bilibiliLoggedIn, setBilibiliLoggedIn] = useState(false)
  const [bilibiliUser, setBilibiliUser] = useState<BilibiliUserInfo | null>(
    null
  )
  const [avatarError, setAvatarError] = useState(false)
  const [animeOpen, setAnimeOpen] = useState(false)
  const [kazumiOpen, setKazumiOpen] = useState(false)
  const [anichOpen, setAnichOpen] = useState(false)
  const [cmsOpen, setCmsOpen] = useState(false)
  const [hghubOpen, setHghubOpen] = useState(false)
  const [serverFilesBrowserOpen, setServerFilesBrowserOpen] = useState(false)
  const [serverFilePath, setServerFilePath] = useState('')
  const {
    qrModalOpen,
    qrDataUrl,
    qrStatus,
    qrMessage,
    handleOpenQrModal,
    handleCloseQrModal,
    handleLogoutBilibili,
  } = useBilibiliQrLogin({
    onLoginSuccess: async () => {
      setBilibiliLoggedIn(true)
      const info = await getBilibiliUserInfo()
      if (info) setBilibiliUser(info)
    },
    onLogoutSuccess: () => {
      setBilibiliLoggedIn(false)
      setBilibiliUser(null)
    },
    logTag: 'MoviePushPanel',
  })
  const [biliSearchOpen, setBiliSearchOpen] = useState(false)
  const [twitchSearchOpen, setTwitchSearchOpen] = useState(false)
  const [crawlerSearchOpen, setCrawlerSearchOpen] = useState(false)

  useEffect(() => {
    void fetchSettings()
  }, [fetchSettings])

  useEffect(() => {
    if (
      !betaFeaturesEnabled &&
      (sourceType === 'anime' ||
        sourceType === 'kazumi' ||
        sourceType === 'anich' ||
        sourceType === 'cms' ||
        sourceType === 'hghub' ||
        sourceType === 'twitch' ||
        sourceType === 'crawler')
    ) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 仅在 betaFeaturesEnabled 切换时回退一次，非每次渲染触发
      setSourceType('bilibili')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [betaFeaturesEnabled])

  useEffect(() => {
    setResolvedMovie(null)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sourceType 变化时重置状态（历史行为保留）
    setOpenlist({ serverUrl: '', path: '' })
    setSelectedMountId('')
    if (sourceType !== 'bilibili') return
    getBilibiliLoginStatus().then((loggedIn) => {
      setBilibiliLoggedIn(loggedIn)
      if (loggedIn) {
        getBilibiliUserInfo().then((info) => {
          if (info) setBilibiliUser(info)
        })
      } else {
        setBilibiliUser(null)
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setResolvedMovie 为稳定 setter
  }, [sourceType])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 头像变化时重置错误状态
    setAvatarError(false)
  }, [bilibiliUser?.avatar])

  const handleSelectAnimeEpisodes = useCallback(
    async (
      kind: 'anime' | 'kazumi' | 'anich' | 'hghub',
      items: { sourceId: string; episode: AniSubsEpisode; title: string }[]
    ): Promise<string[]> => {
      if (!isHost || !roomId) {
        message.error(!isHost ? t('只有房主可以添加影片') : t('未连接房间'))
        return []
      }
      const added: string[] = []
      setLoading(true)
      try {
        for (const [index, item] of items.entries()) {
          setResolveProgress(
            t('正在添加 {{value}}/{{length}} 集...', {
              value: index + 1,
              length: items.length,
            })
          )
          try {
            if (kind === 'anime') {
              await addMovie(roomId, {
                url: `anisubs://${item.sourceId}/${item.episode.id}`,
                title: item.title,
                source: 'anime',
                sourceMeta: {
                  sourceId: item.sourceId,
                  episode: item.episode,
                  originalTitle: item.title,
                },
                serverProxy,
              })
            } else if (kind === 'hghub') {
              const raw = item.episode
                .playbackParams as Partial<HghubPlaybackParams> | null
              if (
                !raw ||
                typeof raw.mediaId !== 'string' ||
                typeof raw.episodeId !== 'string'
              ) {
                throw new Error(t('插件源影片元数据缺失，请重新添加该影片'))
              }
              const resolved = await resolveHghubEpisode(item.sourceId, {
                mediaId: raw.mediaId,
                episodeId: raw.episodeId,
                playlistId:
                  typeof raw.playlistId === 'string'
                    ? raw.playlistId
                    : undefined,
              })
              // 代理决策只由 serverProxy 决定
              const url = serverProxy
                ? buildHghubProxyUrl(resolved.url, resolved.headers)
                : resolved.url
              await addMovie(roomId, {
                url,
                title: item.title,
                source: 'hghub',
                format: resolved.format,
                serverProxy,
                // 播放时按这组 id 重新解析，插件地址非长期有效
                sourceMeta: {
                  kind: 'hghub',
                  plugin: item.sourceId,
                  mediaId: raw.mediaId,
                  episodeId: raw.episodeId,
                  playlistId:
                    typeof raw.playlistId === 'string'
                      ? raw.playlistId
                      : undefined,
                  originalTitle: item.title,
                },
              })
            } else if (kind === 'anich') {
              const resolved = await resolveAnichEpisode(
                item.sourceId,
                item.episode
              )
              // 代理决策只由 serverProxy 决定
              const url = serverProxy
                ? buildAnichProxyUrl(resolved.url, resolved.headers, true)
                : resolved.url
              await addMovie(roomId, {
                url,
                title: item.title,
                source: 'anich',
                format: resolved.format,
                serverProxy,
                // 落元数据供播放时重解析（中转开关切换、直链过期自愈）
                sourceMeta: {
                  kind: 'anich',
                  sourceId: item.sourceId,
                  episode: item.episode,
                  originalTitle: item.title,
                },
              })
              // 单集添加直接自动挂弹幕；批量加整部时等实际播放再到弹幕桥接里按当前集拉取
              if (items.length === 1) {
                void syncAutoAnichDanmaku(item.episode, item.title).catch(
                  (err) => {
                    console.warn(
                      '[MoviePushPanel] auto anich danmaku failed:',
                      err
                    )
                  }
                )
              }
            } else {
              const resolved = await resolveKazumiEpisode(
                item.sourceId,
                item.episode
              )
              // 代理决策只由 serverProxy 决定
              const url = serverProxy
                ? buildKazumiProxyUrl(resolved.url, resolved.headers, true)
                : resolved.url
              await addMovie(roomId, {
                url,
                title: item.title,
                source: 'kazumi',
                format: resolved.format,
                serverProxy,
                // 落元数据供播放时重解析（中转开关切换、直链过期自愈），结构与 ani-subs 一致
                sourceMeta: {
                  kind: 'kazumi',
                  sourceId: item.sourceId,
                  episode: item.episode,
                  originalTitle: item.title,
                },
              })
            }
            added.push(item.episode.id)
          } catch (err) {
            console.error(
              '[MoviePushPanel] batch add anime episode failed:',
              item.title,
              err
            )
          }
        }
        if (added.length === items.length) {
          message.success(t('已添加 {{length}} 集', { length: added.length }))
        } else {
          message.warning(
            t('已添加 {{length}} 集，{{value}} 集失败，可重试', {
              length: added.length,
              value: items.length - added.length,
            })
          )
        }
        await fetchMovies(roomId)
      } catch (err) {
        message.error(
          err instanceof Error ? err.message : t('刷新影片列表失败')
        )
      } finally {
        setLoading(false)
        setResolveProgress('')
      }
      return added
    },
    [isHost, roomId, addMovie, fetchMovies, serverProxy]
  )

  const handleSelectAnimeEpisode = useCallback(
    async (sourceId: string, episode: AniSubsEpisode, title: string) => {
      if (!isHost) {
        message.info(t('只有房主可以播放影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }

      setLoading(true)
      try {
        const resolved = await resolveAniSubsEpisode(sourceId, episode)

        // 代理与否只由 serverProxy 决定：开启时包装代理 URL（携带 Referer/UA）
        // 关闭则直连，浏览器无法为 video.src 设置 Referer/UA
        const finalUrl = serverProxy
          ? buildAniSubsProxyUrl(resolved.url, resolved.headers, true)
          : resolved.url

        // 触发实时预览播放；代理 URL 已含防盗链信息，无需再传 headers
        setPendingPreviewPlay({
          url: finalUrl,
          title,
          sourceType: 'anime',
          format: resolved.format,
          playsvideoEnabled,
          noProxyFallback: !serverProxy,
        })

        // 异步加入影片列表，不阻塞预览
        // 地址带短期签名，落 sourceMeta 供播放时重解析；url 存 sourceId 作标识
        void addMovie(roomId, {
          url: `anisubs://${sourceId}/${episode.id}`,
          title,
          source: 'anime',
          format: resolved.format,
          sourceMeta: {
            sourceId,
            episode,
            originalTitle: title,
          },
          serverProxy,
        })
          .then(() => fetchMovies(roomId))
          .catch((err) => {
            console.error(
              '[MoviePushPanel] addMovie/fetchMovies after preview failed:',
              err
            )
          })

        message.success(t('已开始播放并加入列表'))
      } catch (err) {
        console.error('[MoviePushPanel] select anime episode error:', err)
        message.error(
          err instanceof Error ? err.message : t('加载番剧集数失败')
        )
      } finally {
        setLoading(false)
      }
    },
    [
      isHost,
      roomId,
      addMovie,
      fetchMovies,
      setPendingPreviewPlay,
      playsvideoEnabled,
      serverProxy,
    ]
  )

  const handleSelectKazumiEpisode = useCallback(
    async (sourceId: string, episode: KazumiEpisode, title: string) => {
      if (!isHost) {
        message.info(t('只有房主可以播放影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }

      setLoading(true)
      try {
        const resolved = await resolveKazumiEpisode(sourceId, episode)

        // 代理决策只由 serverProxy 决定
        const finalUrl = serverProxy
          ? buildKazumiProxyUrl(resolved.url, resolved.headers, true)
          : resolved.url

        setPendingPreviewPlay({
          url: finalUrl,
          title,
          sourceType: 'kazumi',
          format: resolved.format,
          playsvideoEnabled,
          noProxyFallback: !serverProxy,
        })

        void addMovie(roomId, {
          url: finalUrl,
          title,
          source: 'kazumi',
          format: resolved.format,
          serverProxy,
          // 落元数据供播放时重解析（中转开关 / 直链过期自愈）
          sourceMeta: {
            kind: 'kazumi',
            sourceId,
            episode,
            originalTitle: title,
          },
        })
          .then(() => fetchMovies(roomId))
          .catch((err) => {
            console.error(
              '[MoviePushPanel] addMovie/fetchMovies after kazumi preview failed:',
              err
            )
          })

        message.success(t('已开始播放并加入列表'))
      } catch (err) {
        console.error('[MoviePushPanel] select kazumi episode error:', err)
        message.error(
          err instanceof Error ? err.message : t('加载番剧集数失败')
        )
      } finally {
        setLoading(false)
      }
    },
    [
      isHost,
      roomId,
      addMovie,
      fetchMovies,
      setPendingPreviewPlay,
      playsvideoEnabled,
      serverProxy,
    ]
  )

  const handleSelectAnichEpisode = useCallback(
    async (sourceId: string, episode: AnichEpisode, title: string) => {
      if (!isHost) {
        message.info(t('只有房主可以播放影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }

      setLoading(true)
      try {
        const resolved = await resolveAnichEpisode(sourceId, episode)

        // 代理决策只由 serverProxy 决定
        const finalUrl = serverProxy
          ? buildAnichProxyUrl(resolved.url, resolved.headers, true)
          : resolved.url

        setPendingPreviewPlay({
          url: finalUrl,
          title,
          sourceType: 'anich',
          format: resolved.format,
          playsvideoEnabled,
          noProxyFallback: !serverProxy,
        })

        void addMovie(roomId, {
          url: finalUrl,
          title,
          source: 'anich',
          format: resolved.format,
          serverProxy,
          // 落元数据供播放时重解析（中转开关 / 直链过期自愈）
          sourceMeta: {
            kind: 'anich',
            sourceId,
            episode,
            originalTitle: title,
          },
        })
          .then(() => fetchMovies(roomId))
          .catch((err) => {
            console.error(
              '[MoviePushPanel] addMovie/fetchMovies after anich preview failed:',
              err
            )
          })

        // 预览/单集添加后自动挂当前集弹幕（服务端弹幕 + 第三方兜底由后端完成）
        void syncAutoAnichDanmaku(episode, title).catch((err) => {
          console.warn('[MoviePushPanel] auto anich danmaku failed:', err)
        })

        message.success(t('已开始播放并加入列表'))
      } catch (err) {
        console.error('[MoviePushPanel] select anich episode error:', err)
        message.error(
          err instanceof Error ? err.message : t('加载番剧集数失败')
        )
      } finally {
        setLoading(false)
      }
    },
    [
      isHost,
      roomId,
      addMovie,
      fetchMovies,
      setPendingPreviewPlay,
      playsvideoEnabled,
      serverProxy,
    ]
  )

  const handleSelectHghubEpisode = useCallback(
    async (plugin: string, episode: AniSubsEpisode, title: string) => {
      if (!isHost) {
        message.info(t('只有房主可以播放影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }
      const raw = episode.playbackParams as Partial<HghubPlaybackParams> | null
      if (
        !raw ||
        typeof raw.mediaId !== 'string' ||
        typeof raw.episodeId !== 'string'
      ) {
        message.error(t('插件源影片元数据缺失，请重新添加该影片'))
        return
      }

      setLoading(true)
      try {
        const resolved = await resolveHghubEpisode(plugin, {
          mediaId: raw.mediaId,
          episodeId: raw.episodeId,
          playlistId:
            typeof raw.playlistId === 'string' ? raw.playlistId : undefined,
        })
        const finalUrl = serverProxy
          ? buildHghubProxyUrl(resolved.url, resolved.headers)
          : resolved.url

        setPendingPreviewPlay({
          url: finalUrl,
          title,
          sourceType: 'hghub',
          format: resolved.format,
          playsvideoEnabled,
          noProxyFallback: !serverProxy,
        })

        void addMovie(roomId, {
          url: finalUrl,
          title,
          source: 'hghub',
          format: resolved.format,
          serverProxy,
          sourceMeta: {
            kind: 'hghub',
            plugin,
            mediaId: raw.mediaId,
            episodeId: raw.episodeId,
            playlistId:
              typeof raw.playlistId === 'string' ? raw.playlistId : undefined,
            originalTitle: title,
          },
        })
          .then(() => fetchMovies(roomId))
          .catch((err) => {
            console.error(
              '[MoviePushPanel] addMovie/fetchMovies after hghub preview failed:',
              err
            )
          })

        message.success(t('已开始播放并加入列表'))
      } catch (err) {
        console.error('[MoviePushPanel] select hghub episode error:', err)
        message.error(
          err instanceof Error ? err.message : t('加载番剧集数失败')
        )
      } finally {
        setLoading(false)
      }
    },
    [
      isHost,
      roomId,
      addMovie,
      fetchMovies,
      setPendingPreviewPlay,
      playsvideoEnabled,
      serverProxy,
    ]
  )

  /** 从剧集 id 反解 CMS 播放定位参数（id = vodId|playFromIndex|episodeIndex） */
  const parseCmsParams = (
    episode: AniSubsEpisode
  ): CmsPlaybackParams | null => {
    const params = episode.playbackParams as Partial<CmsPlaybackParams> | null
    if (
      !params ||
      typeof params.vodId !== 'string' ||
      !params.vodId ||
      typeof params.playFromIndex !== 'number' ||
      typeof params.episodeIndex !== 'number'
    ) {
      return null
    }
    return {
      vodId: params.vodId,
      playFromIndex: params.playFromIndex,
      episodeIndex: params.episodeIndex,
    }
  }

  const buildCmsMoviePayload = useCallback(
    (
      sourceId: string,
      params: CmsPlaybackParams,
      title: string,
      episodeTitle: string,
      serverProxy = false
    ) => ({
      url: `cms://${sourceId}/${params.vodId}|${params.playFromIndex}|${params.episodeIndex}`,
      title,
      source: 'cms',
      // CMS 直链短时效且防盗链，只落 sourceMeta，播放时重解析
      sourceMeta: {
        sourceId,
        vodId: params.vodId,
        vodTitle: title,
        playFromIndex: params.playFromIndex,
        episodeIndex: params.episodeIndex,
        episodeTitle,
      } satisfies CmsSourceMeta,
      // serverProxy 供播放时 resolveCmsOnline 消费
      serverProxy,
    }),
    []
  )

  const handleSelectCmsEpisodes = useCallback(
    async (items: AnimeEpisodeSelection[]): Promise<string[]> => {
      // 批量添加不逐集解析，仅落 sourceMeta，播放时重解析
      if (!isHost || !roomId) {
        message.error(!isHost ? t('只有房主可以添加影片') : t('未连接房间'))
        return []
      }
      const added: string[] = []
      setLoading(true)
      try {
        for (const [index, item] of items.entries()) {
          setResolveProgress(
            t('正在添加 {{value}}/{{length}} 集...', {
              value: index + 1,
              length: items.length,
            })
          )
          try {
            const params = parseCmsParams(item.episode)
            if (!params) throw new Error(t('剧集定位参数无效'))
            await addMovie(
              roomId,
              buildCmsMoviePayload(
                item.sourceId,
                params,
                item.title,
                item.episode.title,
                serverProxy
              )
            )
            added.push(item.episode.id)
          } catch (err) {
            console.error(
              '[MoviePushPanel] batch add cms episode failed:',
              item.title,
              err
            )
          }
        }
        if (added.length === items.length) {
          message.success(t('已添加 {{length}} 集', { length: added.length }))
        } else {
          message.warning(
            t('已添加 {{length}} 集，{{value}} 集失败，可重试', {
              length: added.length,
              value: items.length - added.length,
            })
          )
        }
        await fetchMovies(roomId)
      } catch (err) {
        message.error(
          err instanceof Error ? err.message : t('刷新影片列表失败')
        )
      } finally {
        setLoading(false)
        setResolveProgress('')
      }
      return added
    },
    [isHost, roomId, addMovie, fetchMovies, buildCmsMoviePayload, serverProxy]
  )

  const handleSelectCmsEpisode = useCallback(
    async (sourceId: string, episode: AniSubsEpisode, title: string) => {
      if (!isHost) {
        message.info(t('只有房主可以播放影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }

      const params = parseCmsParams(episode)
      if (!params) {
        message.error(t('剧集定位参数无效，请重新搜索'))
        return
      }

      setLoading(true)
      try {
        // 预览实时解析直链；代理决策只由 serverProxy 决定
        const resolved = await resolveCmsEpisode(sourceId, params)

        const finalUrl = serverProxy
          ? buildCmsProxyUrl(resolved.url, resolved.headers, true)
          : resolved.url

        setPendingPreviewPlay({
          url: finalUrl,
          title,
          sourceType: 'cms',
          format: resolved.format,
          playsvideoEnabled,
          noProxyFallback: !serverProxy,
        })

        // 落 sourceMeta（直链短时效），播放时重解析
        void addMovie(
          roomId,
          buildCmsMoviePayload(
            sourceId,
            params,
            title,
            episode.title,
            serverProxy
          )
        )
          .then(() => fetchMovies(roomId))
          .catch((err) => {
            console.error(
              '[MoviePushPanel] addMovie/fetchMovies after cms preview failed:',
              err
            )
          })

        message.success(t('已开始播放并加入列表'))
      } catch (err) {
        console.error('[MoviePushPanel] select cms episode error:', err)
        message.error(
          err instanceof Error ? err.message : t('加载影片集数失败')
        )
      } finally {
        setLoading(false)
      }
    },
    [
      isHost,
      roomId,
      addMovie,
      fetchMovies,
      setPendingPreviewPlay,
      playsvideoEnabled,
      buildCmsMoviePayload,
      serverProxy,
    ]
  )

  useEffect(() => {
    fetchAllMounts()
      .then((data) => setMounts(data))
      .catch((err) => {
        console.error('[MoviePushPanel] fetch mounts error:', err)
      })
  }, [])

  const handleMountSelect = (value: string) => {
    setSelectedMountId(value)
    const id = Number(value)
    if (!id) return
    const mount = mounts.find((m) => m.id === id)
    if (!mount) return
    if (sourceType === 'webdav') {
      setWebdav({
        serverUrl: mount.serverUrl || '',
        path: normalizeMountPath('path' in mount ? mount.path || '' : ''),
      })
      // 内网挂载强制走服务器转发
      const rawDirectLink = 'directLink' in mount ? mount.directLink : false
      setWebdavDirectLink(
        rawDirectLink && !isInternalOpenListServer(mount.serverUrl || '')
          ? true
          : false
      )
    } else if (sourceType === 'ftp') {
      setFtp((prev) => ({
        ...prev,
        serverUrl: mount.serverUrl || '',
        port: 'port' in mount && mount.port ? mount.port : 21,
        path: normalizeMountPath('path' in mount ? mount.path || '' : ''),
        username: mount.username || '',
        // 密码由后端挂载配置内部管理，列表接口不返回密码
        password: '',
      }))
    } else if (sourceType === 'openlist') {
      setOpenlist({
        serverUrl: mount.serverUrl || '',
        path: normalizeMountPath('path' in mount ? mount.path || '' : ''),
      })
      // 内网挂载强制走服务器转发
      const rawDirectLink = 'directLink' in mount ? mount.directLink : false
      setOpenlistDirectLink(
        rawDirectLink && !isInternalOpenListServer(mount.serverUrl || '')
          ? true
          : false
      )
    } else if (sourceType === 'emby') {
      // Emby 用挂载自带的 API Key / 账号，无需回填表单
      setEmbyDirectLink('directLink' in mount ? mount.directLink : false)
    } else if (sourceType === 'jellyfin') {
      setJellyfinDirectLink('directLink' in mount ? mount.directLink : false)
    }
  }

  // 切换到挂载型来源时预选该类型第一个挂载，选中项类型不符时重选
  // selectedMountId 不在依赖中，手动填写不回弹
  useEffect(() => {
    const mountTypes: SourceType[] = [
      'webdav',
      'ftp',
      'openlist',
      'emby',
      'jellyfin',
    ]
    if (!mountTypes.includes(sourceType)) return
    const current = mounts.find((m) => String(m.id) === selectedMountId)
    if (current && current.type === sourceType) return
    const first = mounts.find((m) => m.type === (sourceType as MountType))
    if (first) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 类型切换时的挂载预选
      handleMountSelect(String(first.id))
    } else if (selectedMountId) {
      setSelectedMountId('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceType, mounts])

  /** 剧集整卡：逐季枚举分集，解析首集作初始源，pages 存分集列表；Season 条目等价整季 */
  const addEmbySeriesCard = useCallback(
    async (
      api: 'emby' | 'jellyfin',
      seriesMountId: number,
      series: EmbyDirectoryEntry
    ) => {
      const browse = api === 'emby' ? browseEmbyMount : browseJellyfinMount
      const resolveFn = api === 'emby' ? resolveEmby : resolveJellyfin
      const directLink = api === 'emby' ? embyDirectLink : jellyfinDirectLink

      setResolveProgress(
        t('正在枚举《{{name}}》的分集...', { name: series.name })
      )
      // 逐季枚举分集：Series 下为 Season（目录），Season 下为 Episode（file）
      const seasons = await browse(seriesMountId, series.path)
      const seasonDirs = seasons.filter(
        (s) => s.type === 'directory' && s.embyType === 'Season'
      )
      const episodeSources =
        seasonDirs.length > 0
          ? seasonDirs
          : // 无季结构的剧集（分集直接挂在 Series 下）：整组当作单季
            [series]
      const episodes: {
        page: number
        cid: number
        part: string
        duration: number
        path: string
        mountId: number
      }[] = []
      for (const season of episodeSources) {
        const eps = await browse(seriesMountId, season.path)
        eps
          // Episode = 刮削库分集；Video = 非刮削库的普通视频文件（无 IndexNumber）
          .filter(
            (e) =>
              e.type === 'file' &&
              (e.embyType === 'Episode' || e.embyType === 'Video')
          )
          .forEach((ep) => {
            // 集号优先用 Emby IndexNumber（SxEy），缺失则从文件名解析
            let label: string
            if (ep.indexNumber != null) {
              label = `S${ep.parentIndexNumber ?? '?'}E${ep.indexNumber}`
            } else {
              const parsed = ep.filePath
                ? parseEpisodeFromFilePath(ep.filePath)
                : null
              label = parsed ? `EP${parsed.episode}` : ''
            }
            if (!label && season !== series) label = season.name
            episodes.push({
              page: episodes.length + 1,
              cid: 0,
              part: label ? `${label} · ${ep.name}` : ep.name,
              duration: ep.duration ?? 0,
              path: ep.path,
              mountId: seriesMountId,
            })
          })
      }
      if (episodes.length === 0) {
        throw new Error(
          t('《{{name}}》下没有可播放的分集', { name: series.name })
        )
      }

      // 解析首集作初始播放源；代理模式 url 由后端重写为 stream URL
      setResolveProgress(
        t('正在解析《{{name}}》第 1 集（共 {{length}} 集）...', {
          name: series.name,
          length: episodes.length,
        })
      )
      const first = await resolveFn(seriesMountId, episodes[0].path)
      const mount = mounts.find((m) => m.id === seriesMountId)
      await addMovie(roomId!, {
        // 直链 URL 内嵌上游令牌，不落库；播放时经 movie-source 实时解析
        url: first.videoUrl,
        title: series.name,
        cover: buildEmbyImageUrl(
          api,
          seriesMountId,
          series.path,
          series.imageTag,
          300
        ),
        source: api,
        format: first.format,
        duration: first.duration,
        serverUrl: mount?.serverUrl,
        sourceMountId: seriesMountId,
        path: episodes[0].path,
        directLink,
        multiVersion: first.multiVersion,
        pages: episodes,
        currentPage: 1,
      })
    },
    [embyDirectLink, jellyfinDirectLink, mounts, roomId, addMovie]
  )

  /** 一键添加整部影片：Series=整部剧，Season=整季 */
  const handleQuickAddSeries = useCallback(
    async (entry: EmbyDirectoryEntry) => {
      if (!isHost) {
        message.info(t('只有房主可以添加影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }
      const mountId = Number(selectedMountId)
      if (!mountId) {
        message.warning(t('请选择已保存的挂载'))
        return
      }
      if (sourceType !== 'emby' && sourceType !== 'jellyfin') return
      setLoading(true)
      try {
        await addEmbySeriesCard(sourceType, mountId, entry)
        message.success(t('已添加《{{name}}》', { name: entry.name }))
      } catch (err) {
        console.error('[MoviePushPanel] quick add series error:', err)
        message.error(
          err instanceof Error ? err.message : t('添加整部影片失败')
        )
      } finally {
        setLoading(false)
        setResolveProgress('')
      }
    },
    [isHost, roomId, selectedMountId, sourceType, addEmbySeriesCard]
  )

  const handleSelectFilesFromMount = useCallback(
    async (paths: string[], entries?: EmbyDirectoryEntry[]) => {
      if (!isHost) {
        message.info(t('只有房主可以添加影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }

      const mountId = Number(selectedMountId)
      if (!mountId) {
        message.warning(t('请选择已保存的挂载'))
        return
      }

      setLoading(true)
      setResolveProgress(
        t('正在批量解析 {{length}} 个文件...', { length: paths.length })
      )
      try {
        let added = 0
        for (const path of paths) {
          const normalizedPath = normalizeMountPath(path)
          if (sourceType === 'webdav' || sourceType === 'openlist') {
            // WebDAV 与 OpenList 共用协议逻辑，仅 API 前缀与直链获取不同
            // 内网地址强制走服务器转发
            const isDirect =
              sourceType === 'webdav'
                ? isWebdavInternal
                  ? false
                  : webdavDirectLink
                : isOpenlistInternal
                  ? false
                  : openlistDirectLink
            const serverUrl =
              (sourceType === 'webdav'
                ? webdav.serverUrl
                : openlist.serverUrl
              ).trim() || undefined
            const resolveMount =
              sourceType === 'webdav' ? resolveWebDAV : resolveOpenList
            const fetchDirect =
              sourceType === 'webdav'
                ? fetchWebDAVDirectUrl
                : fetchOpenListDirectUrl

            if (isDirect) {
              // 后端用挂载凭证取直链（OpenList 为 AList 签名直链，WebDAV 为拼接）与格式
              const direct = await fetchDirect(mountId, normalizedPath)
              const title = extractTitleFromUrl(normalizedPath)
              await addMovie(roomId, {
                url: direct.directUrl,
                title,
                source: sourceType,
                format: direct.format,
                serverUrl,
                sourceMountId: mountId,
                path: normalizedPath,
                directLink: true,
              })
            } else {
              // 代理模式：resolve 返回相对 proxy URL，后端随后用 movieId 重写为 stream URL
              const resolved = await resolveMount(mountId, normalizedPath)
              const title =
                resolved.title || extractTitleFromUrl(normalizedPath)
              await addMovie(roomId, {
                url: resolved.videoUrl,
                title,
                source: sourceType,
                format: resolved.format,
                duration: resolved.duration,
                serverUrl,
                sourceMountId: mountId,
                path: normalizedPath,
                directLink: false,
              })
            }
            added++
          } else if (sourceType === 'ftp') {
            const resolved = await resolveFTPNew(mountId, normalizedPath)
            const title = resolved.title || extractTitleFromUrl(normalizedPath)
            await addMovie(roomId, {
              url: resolved.videoUrl,
              title,
              source: 'ftp',
              format: resolved.format,
              serverUrl: ftp.serverUrl.trim(),
              sourceMountId: mountId,
              path: normalizedPath,
              username: ftp.username || undefined,
              password: ftp.password || undefined,
            })
            added++
          } else if (sourceType === 'emby') {
            const entry = entries?.find((e) => e.path === normalizedPath)
            if (entry?.embyType === 'Series') {
              // 剧集整卡：枚举全部分集，pages 装分集列表
              await addEmbySeriesCard('emby', mountId, entry)
            } else {
              // Emby：解析播放信息，支持服务器转发或直链
              const resolved = await resolveEmby(mountId, normalizedPath)
              const title =
                resolved.title || extractTitleFromUrl(normalizedPath)
              const mount = mounts.find((m) => m.id === mountId)
              await addMovie(roomId, {
                // 直链 URL 内嵌上游令牌，不落库；播放时经 movie-source 实时解析
                url: resolved.videoUrl,
                title,
                source: 'emby',
                format: resolved.format,
                duration: resolved.duration,
                serverUrl: mount?.serverUrl,
                sourceMountId: mountId,
                path: normalizedPath,
                directLink: embyDirectLink,
                multiVersion: resolved.multiVersion,
              })
            }
            added++
          } else if (sourceType === 'jellyfin') {
            const entry = entries?.find((e) => e.path === normalizedPath)
            if (entry?.embyType === 'Series') {
              await addEmbySeriesCard('jellyfin', mountId, entry)
            } else {
              const resolved = await resolveJellyfin(mountId, normalizedPath)
              const title =
                resolved.title || extractTitleFromUrl(normalizedPath)
              const mount = mounts.find((m) => m.id === mountId)
              await addMovie(roomId, {
                url: resolved.videoUrl,
                title,
                source: 'jellyfin',
                format: resolved.format,
                duration: resolved.duration,
                serverUrl: mount?.serverUrl,
                sourceMountId: mountId,
                path: normalizedPath,
                directLink: jellyfinDirectLink,
                multiVersion: resolved.multiVersion,
              })
            }
            added++
          }
        }
        message.success(t('已添加 {{added}} 部影片', { added }))
      } catch (err) {
        console.error('[MoviePushPanel] batch add error:', err)
        message.error(err instanceof Error ? err.message : t('批量添加失败'))
      } finally {
        setLoading(false)
        setResolveProgress('')
      }
    },
    [
      isHost,
      roomId,
      selectedMountId,
      sourceType,
      addEmbySeriesCard,
      webdav.serverUrl,
      webdavDirectLink,
      isWebdavInternal,
      ftp.serverUrl,
      ftp.username,
      ftp.password,
      openlist.serverUrl,
      openlistDirectLink,
      isOpenlistInternal,
      embyDirectLink,
      jellyfinDirectLink,
      mounts,
      addMovie,
    ]
  )

  // 本地服务器文件批量添加：选中即逐个 resolve + addMovie，不回填路径输入框
  const handleSelectFilesFromServer = useCallback(
    async (paths: string[]) => {
      if (!isHost) {
        message.info(t('只有房主可以添加影片'))
        return
      }
      if (!roomId) {
        message.error(t('未连接房间'))
        return
      }

      setLoading(true)
      setResolveProgress(
        t('正在批量解析 {{length}} 个文件...', { length: paths.length })
      )
      try {
        let added = 0
        for (const path of paths) {
          const normalizedPath = path.trim()
          const resolved = await resolveServerFile(normalizedPath)
          const movieUrl = buildServerFileProxyUrl(normalizedPath)
          await addMovie(roomId, {
            url: movieUrl,
            title: resolved.title,
            source: 'server-files',
            format: resolved.format as MediaFormat,
            path: normalizedPath,
            duration: resolved.duration ?? undefined,
            audioCodec: resolved.audioCodec ?? undefined,
          })
          added++
        }
        message.success(t('已添加 {{added}} 部影片', { added }))
      } catch (err) {
        console.error('[MoviePushPanel] batch add server files error:', err)
        message.error(err instanceof Error ? err.message : t('批量添加失败'))
      } finally {
        setLoading(false)
        setResolveProgress('')
      }
    },
    [isHost, roomId, addMovie]
  )

  const resetForm = () => {
    setUrl('')
    setResolvedMovie(null)
    setSelectedMountId('')
    setWebdav({ serverUrl: '', path: '' })
    setWebdavDirectLink(false)
    setOpenlistDirectLink(false)
    setEmbyDirectLink(false)
    setJellyfinDirectLink(false)
    setFtp({ serverUrl: '', path: '', port: 21, username: '', password: '' })
    setOpenlist({ serverUrl: '', path: '' })
    setServerFilePath('')
  }

  // webdav/ftp/openlist/mp4 一步 resolve+add；bilibili 先解析再选清晰度
  // 添加流程拆到 ./movie-submit，此处只做分发
  const handleAddMovie = async (overrideUrl?: string) => {
    if (!isHost) {
      message.info(t('只有房主可以添加影片'))
      return
    }
    if (!roomId) {
      message.error(t('未连接房间'))
      return
    }

    setLoading(true)
    setResolveProgress(t('正在添加影片...'))
    try {
      const ctx: SubmitMovieContext = {
        roomId,
        addMovie,
        resetForm,
        setResolveProgress,
        sourceType,
        url: overrideUrl ?? url,
        resolvedMovie,
        resolvedViaCli: resolvedViaCliRef.current,
        webdav,
        openlist,
        ftp,
        serverFilePath,
        selectedMountId,
        mounts,
        webdavDirectLink,
        openlistDirectLink,
        embyDirectLink,
        jellyfinDirectLink,
        isWebdavInternal,
        isOpenlistInternal,
      }
      if (sourceType === 'bilibili' && resolvedMovie) {
        await addBilibiliMovie({ ...ctx, resolvedMovie })
      } else if (sourceType === 'twitch') {
        await addTwitchMovie(ctx)
      } else if (sourceType === 'mp4') {
        await addMp4Movie(ctx)
      } else if (sourceType === 'webdav' || sourceType === 'openlist') {
        await addPathMountMovie(ctx)
      } else if (sourceType === 'ftp') {
        await addFtpMovie(ctx)
      } else if (sourceType === 'emby') {
        await addMediaServerMovie(ctx, 'Emby')
      } else if (sourceType === 'jellyfin') {
        await addMediaServerMovie(ctx, 'Jellyfin')
      } else if (sourceType === 'server-files') {
        await addServerFilesMovie(ctx)
      }
    } catch (err) {
      console.error('[MoviePushPanel] add movie error:', err)
      message.error(err instanceof Error ? err.message : t('添加影片失败'))
    } finally {
      setLoading(false)
      setResolveProgress('')
    }
  }

  // bilibili 先解析再选清晰度；anime 走独立搜索弹窗；其他源直接 resolve+add
  const renderActionButton = () => (
    <SourceActionButton
      sourceType={sourceType}
      loading={loading}
      disabled={!isHost}
      resolved={Boolean(resolvedMovie)}
      onOpenAnimeSource={() => setAnimeOpen(true)}
      onOpenKazumiSource={() => setKazumiOpen(true)}
      onOpenAnichSource={() => setAnichOpen(true)}
      onOpenCmsSource={() => setCmsOpen(true)}
      onOpenHghubSource={() => setHghubOpen(true)}
      onAdd={() => void handleAddMovie()}
      onResolve={() => void handleResolve()}
    />
  )

  const renderSourceForm = () => {
    switch (sourceType) {
      case 'bilibili':
        return (
          <BilibiliSourceForm
            url={url}
            onChangeUrl={setUrl}
            disabled={!isHost}
            onResolve={() => void handleResolve()}
            onOpenSearch={() => setBiliSearchOpen(true)}
          />
        )
      case 'twitch':
        return (
          <TwitchSourceForm
            url={url}
            onChangeUrl={setUrl}
            onAdd={() => void handleAddMovie()}
            onOpenSearch={() => setTwitchSearchOpen(true)}
            disabled={!isHost}
          />
        )
      case 'mp4':
        return (
          <Mp4SourceForm
            url={url}
            onChangeUrl={setUrl}
            onAdd={() => void handleAddMovie()}
          />
        )
      case 'webdav':
        return (
          <PathMountSourceForm
            key="webdav"
            mountType="webdav"
            mountLabel={t('使用已保存的 WebDAV 挂载')}
            serverPlaceholder={t(
              'WebDAV 服务器地址，如 https://example.com/dav（直链模式必填）'
            )}
            mounts={mounts}
            selectedMountId={selectedMountId}
            onMountSelect={handleMountSelect}
            onBrowseMount={setBrowsingMount}
            value={webdav}
            onPatch={(patch) => setWebdav((prev) => ({ ...prev, ...patch }))}
            directLink={webdavDirectLink}
            onChangeDirectLink={setWebdavDirectLink}
            isInternal={isWebdavInternal}
          />
        )
      case 'openlist':
        return (
          <PathMountSourceForm
            key="openlist"
            mountType="openlist"
            mountLabel={t('使用已保存的 OpenList 挂载')}
            serverPlaceholder={t(
              'OpenList 服务器地址（直链模式必填，已选挂载自动填充）'
            )}
            mounts={mounts}
            selectedMountId={selectedMountId}
            onMountSelect={handleMountSelect}
            onBrowseMount={setBrowsingMount}
            value={openlist}
            onPatch={(patch) => setOpenlist((prev) => ({ ...prev, ...patch }))}
            onSubmitPath={() => void handleAddMovie()}
            directLink={openlistDirectLink}
            onChangeDirectLink={setOpenlistDirectLink}
            isInternal={isOpenlistInternal}
          />
        )
      case 'ftp':
        return (
          <FtpSourceForm
            mounts={mounts}
            selectedMountId={selectedMountId}
            onMountSelect={handleMountSelect}
            onBrowseMount={setBrowsingMount}
            value={ftp}
            onPatch={(patch) => setFtp((prev) => ({ ...prev, ...patch }))}
          />
        )
      case 'emby':
        return (
          <MediaServerSourceForm
            key="emby"
            name="Emby"
            mounts={mounts}
            selectedMountId={selectedMountId}
            onMountSelect={handleMountSelect}
            onBrowseMount={setBrowsingMount}
            url={url}
            onChangeUrl={setUrl}
            onAdd={() => void handleAddMovie()}
            directLink={embyDirectLink}
            onChangeDirectLink={setEmbyDirectLink}
          />
        )
      case 'jellyfin':
        return (
          <MediaServerSourceForm
            key="jellyfin"
            name="Jellyfin"
            mounts={mounts}
            selectedMountId={selectedMountId}
            onMountSelect={handleMountSelect}
            onBrowseMount={setBrowsingMount}
            url={url}
            onChangeUrl={setUrl}
            onAdd={() => void handleAddMovie()}
            directLink={jellyfinDirectLink}
            onChangeDirectLink={setJellyfinDirectLink}
          />
        )
      case 'anime':
        return (
          <SourceHint>
            {t('从 ani-subs 订阅源搜索番剧并选择集数播放。')}
          </SourceHint>
        )
      case 'kazumi':
        return (
          <SourceHint>
            {t('从 Kazumi XPath 规则源搜索番剧并选择集数播放。')}
          </SourceHint>
        )
      case 'anich':
        return (
          <SourceHint>
            {t('从 AniCh 番剧源搜索番剧并选择集数播放。')}
          </SourceHint>
        )
      case 'hghub':
        return (
          <SourceHint>
            {t('从 HGhub 插件源（HPP 协议）搜索影片并选择集数播放。')}
          </SourceHint>
        )
      case 'crawler':
        return (
          <div className="flex flex-col gap-2 rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline-variant)] p-3">
            <Text type="secondary" className="text-xs leading-snug">
              {t('在本机「站点规则」里搜索，选中结果后直接加入房间。')}
            </Text>
            <Button
              variant="primary"
              size="md"
              block
              icon={<Search className="h-4 w-4" />}
              onClick={() => setCrawlerSearchOpen(true)}
              disabled={!isHost}
            >
              {t('打开搜索')}
            </Button>
          </div>
        )
      case 'server-files':
        return (
          <ServerFilesSourceForm
            path={serverFilePath}
            onChangePath={setServerFilePath}
            onOpenBrowser={() => setServerFilesBrowserOpen(true)}
            onAdd={() => void handleAddMovie()}
          />
        )
      default:
        return null
    }
  }

  return (
    <>
      <div className="glass-card zen-card flex h-full min-w-0 flex-col overflow-hidden rounded-[var(--md-sys-shape-corner)]">
        {/* 卡片头部 */}
        <div className="flex items-center gap-2.5 border-b border-[var(--glass-border)] px-4 py-3">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)]"
            style={{
              backgroundColor: 'var(--md-sys-color-secondary-container)',
            }}
          >
            <Plus
              className="h-4 w-4"
              style={{ color: 'var(--md-sys-color-on-secondary-container)' }}
            />
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <Text className="text-sm font-semibold leading-tight">
              {t('添加影片')}
            </Text>
            <Text
              type="secondary"
              className="text-[10px] uppercase tracking-wide"
            >
              {t('选择来源并添加')}
            </Text>
          </div>
        </div>

        {/* 卡片内容 */}
        <div className="zen-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3">
          <Dropdown
            value={
              CRAWL_GROUP_SOURCES.has(sourceType)
                ? CRAWLER_SEARCH_VALUE
                : sourceType
            }
            options={ALL_SOURCE_OPTIONS.filter(
              (opt) =>
                (!opt.rootOnly || userRole === 'root') &&
                // 内置库由「全网搜片」子源选择，顶层不单列
                !CRAWL_GROUP_SOURCES.has(opt.value) &&
                // Beta 关闭时番剧源、全网搜片与 Twitch 直播不显示
                (betaFeaturesEnabled || !BETA_ONLY_OPTIONS.has(opt.value)) &&
                // 挂载类型需有对应挂载才显示
                !(
                  ['webdav', 'ftp', 'openlist', 'emby', 'jellyfin'].includes(
                    opt.value
                  ) && mounts.filter((m) => m.type === opt.value).length === 0
                )
            )}
            onChange={(value) => {
              // 「全网搜片」先进分组（本地规则），再在下面选具体库
              if (value === CRAWLER_SEARCH_VALUE) {
                setSourceType('crawler')
                return
              }
              setSourceType(value as SourceType)
            }}
          />

          {CRAWL_GROUP_SOURCES.has(sourceType) && (
            <Dropdown
              value={crawlLibraryOf(sourceType)}
              options={CRAWL_LIBRARY_OPTIONS.map((item) => ({
                value: item.value,
                label: t(item.label),
              }))}
              onChange={(value) =>
                setSourceType(CRAWL_LIBRARY_SOURCES[value as CrawlLibrary])
              }
            />
          )}

          {renderSourceForm()}

          {/* 本地规则库用主按钮搜索，不显示通用添加按钮 */}
          {sourceType !== 'crawler' && renderActionButton()}

          {/* 服务器中转开关：仅数据源类（ani/kazumi/cms/hghub）显示。默认关闭时
              直连源站，服务器零媒体流量；带防盗链的源需开启才能播放
              （浏览器无法设置 Referer/UA）；开启后媒体流经服务器中转。
              ani/cms 播放时重解析消费，kazumi 添加时物化为代理 URL */}
          {(sourceType === 'anime' ||
            sourceType === 'kazumi' ||
            sourceType === 'anich' ||
            sourceType === 'cms' ||
            sourceType === 'hghub') && (
            <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-[var(--md-sys-shape-corner)] bg-[var(--md-sys-color-surface-container-high)]">
              <div className="min-w-0">
                <Text className="block text-xs font-medium">
                  {t('服务器中转')}
                </Text>
                <Text
                  type="secondary"
                  className="block text-[11px] leading-snug mt-0.5"
                >
                  {t(
                    '关闭（默认）：一律直连源站，服务器零媒体流量，带防盗链的源需开启才能播放。开启：媒体流一律经服务器中转，兼容性最好但占用服务器流量。'
                  )}
                </Text>
              </div>
              <Switch
                checked={serverProxy}
                disabled={!isHost}
                aria-label={t('服务器中转')}
                onChange={(e) => setServerProxy(e.target.checked)}
              />
            </div>
          )}

          {/* 浏览器转码引擎开关：仅挂载/文件类源显示；B站 解析出的
              MP4/DASH 原生可播，无需转码 */}
          {sourceType !== 'bilibili' && (
            <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-[var(--md-sys-shape-corner)] bg-[var(--md-sys-color-surface-container-high)]">
              <div className="min-w-0">
                <Text className="block text-xs font-medium">
                  {t('浏览器转码引擎')}
                </Text>
                <Text
                  type="secondary"
                  className="block text-[11px] leading-snug mt-0.5"
                >
                  {t(
                    '开启：MKV/DTS 等非常规格式由浏览器端重封装/转码播放。关闭：强制原生直连，不兼容编码将无声。'
                  )}
                </Text>
              </div>
              <Switch
                checked={playsvideoEnabled}
                disabled={!isHost}
                aria-label={t('浏览器转码引擎')}
                onChange={(e) => setPlaysvideoEnabled(e.target.checked)}
              />
            </div>
          )}

          {resolveProgress && (
            <div
              className="flex items-center gap-2 rounded-[var(--md-sys-shape-corner)] px-3 py-2 text-xs"
              style={{
                backgroundColor: 'var(--md-sys-color-primary-container)',
                color: 'var(--md-sys-color-on-primary-container)',
              }}
            >
              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
              <Text className="text-xs">{resolveProgress}</Text>
            </div>
          )}

          {sourceType === 'bilibili' &&
            resolvedMovie?.acceptQuality &&
            resolvedMovie.acceptQuality.length > 0 && (
              <>
                <Dropdown
                  value={String(
                    resolvedMovie.currentQn ??
                      resolvedMovie.acceptQuality[0]?.id
                  )}
                  options={resolvedMovie.acceptQuality.map((q) => {
                    const base = q.resolution
                      ? `${q.label} · ${q.resolution}`
                      : q.label
                    const hdrLabel = hdrUnsupportedLabel()
                    return {
                      label:
                        hdrLabel && isHdrQn(q.id)
                          ? `${base}（${hdrLabel}）`
                          : base,
                      value: String(q.id),
                    }
                  })}
                  onChange={(value) => void handleQualityChange(value)}
                  disabled={qualityLoading || !isHost}
                />
              </>
            )}

          {sourceType === 'bilibili' &&
            resolvedMovie?.pages &&
            resolvedMovie.pages.length > 1 && (
              <Button
                variant="secondary"
                size="sm"
                block
                icon={<ListVideo className="h-4 w-4" />}
                onClick={() => setShowPageSelector(true)}
                disabled={pageSelectLoading || !isHost}
              >
                {resolvedMovie.currentPage
                  ? t('P{{currentPage}} {{value}} · 点击切换', {
                      currentPage: resolvedMovie.currentPage,
                      value:
                        resolvedMovie.pages.find(
                          (p) => p.page === resolvedMovie.currentPage
                        )?.part ?? '',
                    })
                  : t('共 {{length}} P · 点击选择', {
                      length: resolvedMovie.pages.length,
                    })}
              </Button>
            )}

          {sourceType === 'bilibili' && (
            <div
              className="rounded-[var(--md-sys-shape-corner)] p-2.5"
              style={{
                backgroundColor: 'var(--glass-bg)',
              }}
            >
              <div className="flex items-center gap-2">
                <FileVideo
                  className="h-3.5 w-3.5"
                  style={{ color: 'var(--md-sys-color-primary)' }}
                />
                <Text
                  type="secondary"
                  className="text-[10px] uppercase tracking-wide"
                >
                  {t('B站 登录状态')}
                </Text>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded-[var(--md-sys-shape-corner)] p-1">
                {bilibiliLoggedIn && bilibiliUser ? (
                  <>
                    {avatarError || !bilibiliUser.avatar ? (
                      <div
                        className="flex h-6 w-6 items-center justify-center rounded-full"
                        style={{
                          backgroundColor: 'var(--glass-bg)',
                          border:
                            '1px solid var(--md-sys-color-outline-variant)',
                        }}
                      >
                        <User className="h-3.5 w-3.5" />
                      </div>
                    ) : (
                      <img
                        src={buildBilibiliImageProxyUrl(bilibiliUser.avatar)}
                        alt={bilibiliUser.name}
                        className="h-6 w-6 rounded-full object-cover"
                        onError={() => setAvatarError(true)}
                      />
                    )}
                    <Text className="text-xs">{bilibiliUser.name}</Text>
                    {bilibiliUser.vipStatus === 1 ? (
                      <Tag
                        color="warning"
                        className="shrink-0 px-1.5 py-0 text-[10px]"
                      >
                        <Crown className="mr-0.5 h-3 w-3" />
                        {t('大会员')}
                      </Tag>
                    ) : (
                      <Tag
                        color="default"
                        className="shrink-0 px-1.5 py-0 text-[10px]"
                      >
                        {t('普通账号')}
                      </Tag>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      icon={<LogOut className="h-3 w-3" />}
                      onClick={(e) => {
                        e.stopPropagation()
                        handleLogoutBilibili()
                      }}
                    >
                      {t('退出')}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    icon={<QrCode className="h-3 w-3" />}
                    onClick={(e) => {
                      e.stopPropagation()
                      handleOpenQrModal()
                    }}
                  >
                    {t('扫码登录 B站')}
                  </Button>
                )}
              </div>
              <Paragraph type="secondary" className="m-0 mt-1.5 text-[11px]">
                {bilibiliLoggedIn
                  ? bilibiliUser?.vipStatus === 1
                    ? t('大会员账号，可解析 4K / 1080P 高码率等专属画质')
                    : t('已登录，可解析高画质视频')
                  : t('未登录时只能解析低画质或试看片段')}
              </Paragraph>
            </div>
          )}
        </div>
      </div>

      {sourceType === 'anime' && (
        <AniSubsSelector
          open={animeOpen}
          onOpenChange={setAnimeOpen}
          onSelectEpisode={handleSelectAnimeEpisode}
          onSelectEpisodes={(items) =>
            handleSelectAnimeEpisodes('anime', items)
          }
          disabled={!isHost || loading}
        />
      )}

      {sourceType === 'kazumi' && (
        <KazumiSelector
          open={kazumiOpen}
          onOpenChange={setKazumiOpen}
          onSelectEpisode={handleSelectKazumiEpisode}
          onSelectEpisodes={(items) =>
            handleSelectAnimeEpisodes('kazumi', items)
          }
          disabled={!isHost || loading}
        />
      )}

      {sourceType === 'anich' && (
        <AnichSelector
          open={anichOpen}
          onOpenChange={setAnichOpen}
          onSelectEpisode={handleSelectAnichEpisode}
          onSelectEpisodes={(items) =>
            handleSelectAnimeEpisodes('anich', items)
          }
          disabled={!isHost || loading}
        />
      )}

      {sourceType === 'hghub' && (
        <HghubSelector
          open={hghubOpen}
          onOpenChange={setHghubOpen}
          onSelectEpisode={handleSelectHghubEpisode}
          onSelectEpisodes={(items) =>
            handleSelectAnimeEpisodes('hghub', items)
          }
          disabled={!isHost || loading}
        />
      )}

      {sourceType === 'cms' && (
        <CmsSelector
          open={cmsOpen}
          onOpenChange={setCmsOpen}
          onSelectEpisode={handleSelectCmsEpisode}
          onSelectEpisodes={handleSelectCmsEpisodes}
          disabled={!isHost || loading}
        />
      )}

      <Modal
        open={qrModalOpen}
        onClose={handleCloseQrModal}
        title={t('扫码登录哔哩哔哩')}
        footer={
          <Button variant="secondary" size="sm" onClick={handleCloseQrModal}>
            {t('关闭')}
          </Button>
        }
      >
        <div className="flex flex-col items-center gap-4">
          {qrDataUrl ? (
            <img
              src={qrDataUrl}
              alt={t('哔哩哔哩登录二维码')}
              className="rounded-lg border"
              style={{
                width: 200,
                height: 200,
                borderColor: 'var(--md-sys-color-outline-variant)',
              }}
            />
          ) : (
            <div
              className="glass flex items-center justify-center rounded-lg"
              style={{
                width: 200,
                height: 200,
              }}
            >
              <Text>{t('正在生成二维码…')}</Text>
            </div>
          )}
          <Paragraph
            type={
              qrStatus === 2
                ? 'success'
                : qrStatus === 3
                  ? 'danger'
                  : 'secondary'
            }
            className="m-0 text-sm"
          >
            {qrMessage}
          </Paragraph>
          {qrStatus === 3 && (
            <Button variant="primary" size="sm" onClick={handleOpenQrModal}>
              {t('重新获取二维码')}
            </Button>
          )}
        </div>
      </Modal>

      {browsingMount?.type === 'webdav' ? (
        <WebDAVBrowser
          mountId={browsingMount.id}
          open={!!browsingMount}
          onClose={() => setBrowsingMount(null)}
          onSelectFiles={handleSelectFilesFromMount}
          selectable
        />
      ) : browsingMount?.type === 'openlist' ? (
        <OpenListBrowser
          mountId={browsingMount.id}
          open={!!browsingMount}
          onClose={() => setBrowsingMount(null)}
          onSelectFiles={handleSelectFilesFromMount}
          selectable
        />
      ) : (
        <MountBrowser
          mount={browsingMount}
          open={!!browsingMount}
          onClose={() => setBrowsingMount(null)}
          onSelectFiles={handleSelectFilesFromMount}
          onQuickAddSeries={handleQuickAddSeries}
          selectable
        />
      )}

      <ServerFilesBrowser
        open={serverFilesBrowserOpen}
        onClose={() => setServerFilesBrowserOpen(false)}
        onConfirm={handleSelectFilesFromServer}
      />

      {sourceType === 'bilibili' && (
        <BiliSearchModal
          open={biliSearchOpen}
          onClose={() => setBiliSearchOpen(false)}
          onSelect={(videoUrl) => {
            setUrl(videoUrl)
            setBiliSearchOpen(false)
            void handleResolve(videoUrl)
          }}
        />
      )}

      {sourceType === 'twitch' && (
        <TwitchSearchModal
          open={twitchSearchOpen}
          onClose={() => setTwitchSearchOpen(false)}
          onSelect={(pickedUrl) => {
            setUrl(pickedUrl)
            setTwitchSearchOpen(false)
            void handleAddMovie(pickedUrl)
          }}
        />
      )}

      <CrawlerSearchModal
        open={crawlerSearchOpen}
        onClose={() => setCrawlerSearchOpen(false)}
      />

      {sourceType === 'bilibili' && resolvedMovie?.pages && (
        <Modal
          open={showPageSelector}
          onClose={() => setShowPageSelector(false)}
          title={t('选择分集')}
          footer={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowPageSelector(false)}
            >
              {t('取消（使用当前分集）')}
            </Button>
          }
        >
          <div className="flex max-h-[400px] flex-col gap-1.5 overflow-y-auto">
            {resolvedMovie.pages.map((page) => {
              const isSelected = page.page === (resolvedMovie.currentPage ?? 1)
              return (
                <div
                  key={page.page}
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded-[var(--md-sys-shape-corner)] border p-3 transition-all hover:-translate-y-0.5 hover:shadow-md',
                    isSelected
                      ? 'border-[var(--md-sys-color-primary)] bg-[var(--md-sys-color-primary-container)]'
                      : 'glass border-transparent hover:border-[var(--md-sys-color-outline-variant)]'
                  )}
                  onClick={() => void handlePageSelect(page.page)}
                >
                  <div
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)] text-xs font-medium"
                    style={{
                      backgroundColor: isSelected
                        ? 'var(--md-sys-color-primary)'
                        : 'color-mix(in srgb, var(--md-sys-color-primary) 12%, transparent)',
                      color: isSelected
                        ? 'var(--md-sys-color-on-primary)'
                        : 'var(--md-sys-color-primary)',
                    }}
                  >
                    {page.page}
                  </div>
                  <div className="min-w-0 flex-1">
                    <Paragraph
                      className={cn(
                        'm-0 truncate text-sm font-medium',
                        isSelected &&
                          'text-[var(--md-sys-color-on-primary-container)]'
                      )}
                      title={page.part}
                    >
                      {page.part}
                    </Paragraph>
                    {page.duration > 0 && (
                      <Text
                        type="secondary"
                        className={cn(
                          'text-[10px] uppercase tracking-wide',
                          isSelected &&
                            'text-[var(--md-sys-color-on-primary-container)]'
                        )}
                      >
                        {formatDuration(page.duration, '')}
                        {page.badge ? ` · ${page.badge}` : ''}
                      </Text>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </Modal>
      )}
    </>
  )
}
