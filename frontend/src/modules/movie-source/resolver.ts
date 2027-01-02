/**
 * 影片播放源解析：把「影片记录 → 可 attach 的播放源字段」收敛为纯数据函数，副作用留在调用方；
 * B站 在线解析，恢复场景优先复用旧 URL（失败时由调用方回退在线解析），其余源直接用影片字段
 */
import type { AnichSourceMeta, Movie } from '@/store/roomStore'
import { useRoomStore } from '@/store/roomStore'
import { detectMediaFormat, type MediaFormat } from '@/lib/mediaFormat'
import {
  resolveBilibiliWithOptions,
  resolveBilibiliLive,
} from '@/modules/bilibili/bilibiliApi'
import {
  extractBvid,
  resolveBilibiliViaCli,
  wrapResolvedSourceWithCliProxy,
} from '@/modules/bilibili/cliApi'
import { extractLiveRoomId } from '@/modules/bilibili/live'
import {
  resolveMovieTargetCid,
  resolveMovieTargetPage,
} from '@/modules/bilibili/resolve-target'
import { resolveTwitchLive } from '@/modules/twitch/api'
import { useCliAgentStore } from '@/store/cliAgentStore'
import { getBilibiliParseOptions } from '@/modules/bilibili/parseOptions'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import type { QualityOption } from './resolveSource'
import { buildServerFileProxyUrl } from '@/modules/server-files/serverFilesApi'
import { resolveMovieDirectUrl } from '@/modules/direct-link/directLinkApi'
import { resolveAniSubsEpisode } from '@/modules/anisubs'
import { resolveKazumiEpisode } from '@/modules/kazumi/api'
import { resolveAnichEpisode } from '@/modules/anich/api'
import { resolveHghubEpisode } from '@/modules/hghub/api'
import { resolveCmsEpisode } from '@/modules/cms/api'
import { buildAntileechProxyUrl } from '@/lib/antileech-proxy-url'
import type { CmsSourceMeta } from '@/modules/cms/types'
import { usesDirectMedia } from './media-policy'
import { getEmbyApiMovieSource } from '@/modules/emby/embyApi'
import { getEmbyMediaSourceId } from '@/modules/emby/playbackMode'
import { t } from '@/i18n'

/** 房主刷新恢复时由后端返回的最近一次播放状态（源相关子集） */
export interface RecoverySourceInfo {
  currentTime: number
  playbackRate: number
  isPlaying: boolean
  duration?: number
  sourceUrl?: string
  sourceType?: string
  audioUrl?: string
  format?: MediaFormat
  videoCodec?: string
  audioCodec?: string
  cid?: number
  currentQn?: number
  acceptQuality?: QualityOption[]
  currentMovieId?: number
  headers?: Record<string, string>
}

/** 解析出的播放源字段（供构建 WatchTogetherState） */
export interface ResolvedMovieSource {
  sourceUrl: string
  audioUrl?: string
  format?: MediaFormat
  videoCodec?: string
  audioCodec?: string
  cid?: number
  duration: number
  currentQn?: number
  acceptQuality?: QualityOption[]
  headers?: Record<string, string>
  /** 本次是否复用了 recovery 旧 URL；attach 失败时调用方应重新在线解析 */
  reusedRecoveryUrl: boolean
  /** 影片级播放引擎开关；false 强制原生直连，失败不回退管线 */
  playsvideoEnabled?: boolean
  /** 直链模式：直连失败不回退服务器代理，直接提示错误 */
  noProxyFallback?: boolean
  /** 直播源：sourceUrl 为 FLV/HLS 长连接，duration 为 0，不 seek */
  isLive?: boolean
  /** 直播走各端 CLI 直连 CDN，不经服务器中转 */
  liveDirect?: boolean
}

export interface ResolveMovieSourceOptions {
  movie: Movie
  /** 归一化源类型，mp4 已映射为 url */
  sourceType: string
  /** 仅当 currentMovieId 匹配时传入 */
  recovery?: RecoverySourceInfo | null
  /** B站 在线解析进度回调 */
  onProgress?: (step: string, message: string) => void
}

/** CLI 代理地址统一改写为 127.0.0.1，避免浏览器跨域拦截 */
function normalizeLocalCliProxyUrl(proxyUrl: string): string {
  try {
    const url = new URL(proxyUrl)
    url.hostname = '127.0.0.1'
    return url.toString()
  } catch {
    return proxyUrl
  }
}

/**
 * 取第一个 CLI 代理地址；代理在服务端全局注册并已按归属过滤。
 * 不依赖 localOnline 健康检查，实际不可用时由后续 fetch 报错
 */
export function getActiveCliProxyUrl(): string | null {
  const { agents } = useCliAgentStore.getState()
  if (agents.length === 0) return null
  return normalizeLocalCliProxyUrl(agents[0].proxyUrl)
}

/**
 * CLI 解析来源：host 用服务端房主身份，local 用本机 Cookie；
 * 旧版 CLI 未上报时按 local 处理
 */
export function getActiveCliResolveSource(): 'host' | 'local' {
  const { agents } = useCliAgentStore.getState()
  return agents[0]?.resolveSource === 'host' ? 'host' : 'local'
}

/** CLI 代理决策（纯数据，不抛错）：cliOnly 或影片级 CLI 启用时返回代理地址，否则返回 null */
export function resolveBilibiliCliProxyDecision(movie: Movie): {
  cliOnly: boolean
  proxyUrl: string | null
  cliEnabled: boolean
  /** 房主直链：服务端解析，CLI 只转发 */
  hostResolve: boolean
} {
  const { cliEnabled } = getBilibiliParseOptions(movie.id)
  const cliOnly = movie.cliOnly === true
  const proxyUrl = cliOnly || cliEnabled ? getActiveCliProxyUrl() : null
  const hostResolve = !!proxyUrl && getActiveCliResolveSource() === 'host'
  return { cliOnly, proxyUrl, cliEnabled, hostResolve }
}

/** PGC 判定：bangumi ep/ss 链接或分集带 epId，用于限定「仅 CLI 模式」的适用范围 */
export function isBilibiliPgcMovie(
  movie: Pick<Movie, 'url' | 'pages'> | null | undefined
): boolean {
  if (!movie) return false
  if (/bangumi\/play\/(ep|ss)\d+|ep_id=\d+/i.test(movie.url)) return true
  return !!movie.pages?.some((p) => p.epId != null)
}

/**
 * 实际生效的 MP4 偏好：CLI 已连接走 DASH，未连接回退服务器 MP4；
 * 未启用 CLI 时服务器禁 DASH 或未显式配置则按管理员默认解析参数
 */
export function getEffectivePreferMp4(movieId: number): boolean {
  const parsePrefs = getBilibiliParseOptions(movieId)
  const { preferMp4, cliEnabled } = parsePrefs
  if (cliEnabled) {
    return getActiveCliProxyUrl() ? false : true
  }
  const settings = useSystemSettingsStore.getState()
  if (settings.dashDisabled) {
    return true
  }
  if (parsePrefs.configured) {
    return preferMp4
  }
  // 未显式配置按管理员默认值；cliOnly 在此仅映射为 preferMp4=true
  const movie = useRoomStore.getState().movies.find((m) => m.id === movieId)
  const defaultMode = isBilibiliPgcMovie(movie)
    ? settings.bilibiliPgcDefaultMode
    : settings.bilibiliDefaultParseMode
  return defaultMode !== 'dash'
}

function mapResolvedSourceToMovieSource(
  resolved: {
    videoUrl: string
    audioUrl?: string
    format?: MediaFormat
    videoCodec?: string
    audioCodec?: string
    cid?: number
    duration?: number
    currentQn?: number
    acceptQuality?: QualityOption[]
    isLive?: boolean
  },
  movie: Movie
): ResolvedMovieSource {
  if (!resolved.videoUrl) {
    throw new Error(t('未获取到对应清晰度的播放地址'))
  }
  return {
    sourceUrl: resolved.videoUrl,
    audioUrl: resolved.audioUrl,
    format: resolved.format,
    videoCodec: resolved.videoCodec,
    audioCodec: resolved.audioCodec,
    cid: resolved.cid,
    duration: resolved.duration ?? movie.duration ?? 0,
    currentQn: resolved.currentQn ?? movie.currentQn,
    acceptQuality: resolved.acceptQuality ?? movie.acceptQuality,
    headers: undefined,
    reusedRecoveryUrl: false,
    isLive: resolved.isLive === true,
  }
}

/** B站 解析缓存 5 分钟；CDN URL 有效期约 2-3 小时，key 含 qn、preferMp4、代理等维度 */
const BILIBILI_RESOLVE_CACHE_TTL_MS = 5 * 60 * 1000
const bilibiliResolveCache = new Map<
  string,
  {
    resolved: ResolvedMovieSource
    expiresAt: number
  }
>()

function buildBilibiliResolveCacheKey(
  movieId: number,
  qn: number | null | undefined,
  preferMp4: boolean,
  cliProxyUrl: string | null,
  useHostCookie: boolean,
  page: number | null | undefined,
  cid: number | null | undefined,
  cliHost: boolean
): string {
  return `${movieId}|${qn ?? '-'}|${preferMp4 ? 'mp4' : 'dash'}|${
    cliProxyUrl ?? 'server'
  }|${useHostCookie ? 'host' : 'self'}|p${page ?? '-'}|c${cid ?? '-'}|${
    cliHost ? 'clihost' : 'cliself'
  }`
}

/** 强制刷新时清空该影片的全部缓存条目 */
function purgeBilibiliResolveCache(movieId: number): void {
  const prefix = `${movieId}|`
  for (const key of Array.from(bilibiliResolveCache.keys())) {
    if (key.startsWith(prefix)) bilibiliResolveCache.delete(key)
  }
}

/**
 * 在线解析 B站 playurl：CLI 已连接则用本地 Cookie 解析，未连接回退服务器 MP4；
 * 结果缓存 5 分钟，forceRefresh 时绕过并清空旧条目
 */
export async function resolveBilibiliOnline(
  movie: Movie,
  onProgress?: (step: string, message: string) => void,
  options?: {
    preferMp4?: boolean
    forceRefresh?: boolean
    /** 多 P 目标分 P；切 P 后 movie.url 不变，服务器解析须显式传 page；缓存 key 含此维度 */
    page?: number
    /** 服务器解析是否用房主 Cookie（默认 true）；本地 CLI 不受影响 */
    useHostCookie?: boolean
  }
): Promise<ResolvedMovieSource> {
  // 直播地址带签名且每次开播会变，不缓存、不复用旧地址
  const liveRoomId = extractLiveRoomId(movie.url)
  if (liveRoomId > 0) {
    const live = await resolveBilibiliLive(movie.url, {
      // 用房主身份取流，大会员可拿原画
      movieId: options?.useHostCookie !== false ? movie.id : undefined,
    })
    if (live.liveStatus !== 1 || !live.videoUrl) {
      throw new Error(t('主播当前未开播，请开播后再播放'))
    }
    return {
      sourceUrl: live.videoUrl,
      format: live.format,
      duration: 0,
      currentQn: live.currentQn,
      acceptQuality: live.qualities,
      headers: undefined,
      reusedRecoveryUrl: false,
      isLive: true,
      // 直播 CDN 要求 Referer/Origin 为 live.bilibili.com，浏览器直连会被拒
      // 不经服务器只能靠各端 CLI 代理；这里返回 CDN 原地址，由播放层包装
      // 不能把 127.0.0.1 地址广播出去
      liveDirect: movie.serverProxy !== true,
    }
  }

  const { cliOnly, proxyUrl, cliEnabled, hostResolve } =
    resolveBilibiliCliProxyDecision(movie)
  if (cliOnly && !proxyUrl) {
    throw new Error(
      t(
        '该影片已开启「仅允许CLI模式」：请安装并连接 ZViewer CLI 后观看（此影片不经服务器转发媒体流）'
      )
    )
  }
  const effectivePreferMp4 =
    options?.preferMp4 ?? getEffectivePreferMp4(movie.id)
  const forceDash = (cliEnabled || cliOnly) && !!proxyUrl

  if (cliEnabled && !proxyUrl) {
    console.warn(
      '[movie-source-resolver] CLI 已启用但本地代理未连接，回退服务器 MP4 解析'
    )
  }

  const forceRefresh = options?.forceRefresh === true
  // 不携带 qn：服务端按账号权限给最高档；固定旧 currentQn 会永久固化低清晰度
  // 用户手动切档走 useBilibiliQuality，不经过本函数
  const requestedQn: number | undefined = undefined
  const useHostCookie = options?.useHostCookie !== false
  // 多 P 影片必须解析到当前分 P：显式 page 优先，其次按当前 cid 定位，
  // 否则切 P 后重新加载/回访会落到第 1 P（时长与内容都变成第 1 P）
  const targetPage = resolveMovieTargetPage(movie, options?.page)
  const targetCid = resolveMovieTargetCid(movie, options?.page)
  const cacheKey = buildBilibiliResolveCacheKey(
    movie.id,
    requestedQn,
    effectivePreferMp4,
    proxyUrl,
    useHostCookie,
    targetPage,
    targetCid,
    hostResolve
  )
  if (!forceRefresh) {
    const cached = bilibiliResolveCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      console.log('[movie-source-resolver] B站 解析命中缓存:', cacheKey)
      return cached.resolved
    }
  } else {
    purgeBilibiliResolveCache(movie.id)
  }

  let resolvedSource: ResolvedMovieSource
  const bvid = extractBvid(movie.url)
  if (proxyUrl && hostResolve) {
    // 房主直链：服务端解析后包装成本地 CLI 代理，服务器零媒体流量
    // skipCdnCheck：机房探测不代表用户网络，避免误降级成 MP4
    const resolved = await resolveBilibiliWithOptions(
      movie.url,
      requestedQn,
      onProgress,
      {
        preferMp4: effectivePreferMp4,
        forceDash,
        movieId: movie.id,
        page: targetPage,
        cid: targetCid,
        cliHost: true,
        skipCdnCheck: true,
      }
    )
    resolvedSource = mapResolvedSourceToMovieSource(
      wrapResolvedSourceWithCliProxy(proxyUrl, resolved),
      movie
    )
  } else if (proxyUrl && bvid) {
    const resolved = await resolveBilibiliViaCli(
      proxyUrl,
      bvid,
      targetCid,
      requestedQn,
      effectivePreferMp4,
      forceDash,
      targetPage
    )
    resolvedSource = mapResolvedSourceToMovieSource(resolved, movie)
  } else {
    const resolved = await resolveBilibiliWithOptions(
      movie.url,
      requestedQn,
      onProgress,
      {
        preferMp4: effectivePreferMp4,
        // PGC ep 链接不走 CLI 的 bvid 分支，服务器解析同样锚定房主
        movieId: useHostCookie ? movie.id : undefined,
        // UGC 多 P 按目标分 P 解析；PGC 优先按 cid 定位目标集
        page: targetPage,
        cid: targetCid,
      }
    )
    resolvedSource = mapResolvedSourceToMovieSource(resolved, movie)
  }

  bilibiliResolveCache.set(cacheKey, {
    resolved: resolvedSource,
    expiresAt: Date.now() + BILIBILI_RESOLVE_CACHE_TTL_MS,
  })
  return resolvedSource
}

/**
 * 在线解析 ani-subs 地址；URL 带短期 token，每次播放都重新解析；
 * 代理只由 movie.serverProxy 决定：开启走后端代理，关闭直连源站
 * @throws sourceMeta 缺失或解析失败
 */
export async function resolveAnimeOnline(
  movie: Movie
): Promise<ResolvedMovieSource> {
  if (!movie.sourceMeta || !('episode' in movie.sourceMeta)) {
    throw new Error(t('番剧源元数据缺失，请重新添加该番剧'))
  }

  const { sourceId, episode } = movie.sourceMeta
  const resolved = await resolveAniSubsEpisode(sourceId, episode)

  // 代理仅由 movie.serverProxy 决定，不自动回退代理
  const finalUrl =
    movie.serverProxy === true
      ? buildAntileechProxyUrl('anisubs', resolved.url, resolved.headers, {
          force: true,
          relative: true,
        })
      : resolved.url

  return {
    noProxyFallback: usesDirectMedia(movie),
    sourceUrl: finalUrl,
    audioUrl: undefined,
    format: resolved.format as MediaFormat | undefined,
    videoCodec: undefined,
    audioCodec: undefined,
    duration: movie.duration ?? 0,
    headers: undefined,
    reusedRecoveryUrl: false,
    playsvideoEnabled: movie.playsvideoEnabled !== false,
  }
}

/** 从旧物化的 Kazumi 代理 URL 还原源直链与防盗链 headers，非代理地址返回 null */
function parseKazumiProxyUrl(
  url: string
): { sourceUrl: string; headers?: Record<string, string> } | null {
  try {
    const parsed = new URL(url, 'http://local.invalid')
    if (!/\/api\/stream\/kazumi\/proxy$/.test(parsed.pathname)) return null
    const sourceUrl = parsed.searchParams.get('url')
    if (!sourceUrl) return null
    const headers: Record<string, string> = {}
    for (const [query, header] of [
      ['referer', 'Referer'],
      ['userAgent', 'User-Agent'],
      ['origin', 'Origin'],
      ['cookie', 'Cookie'],
    ] as const) {
      const value = parsed.searchParams.get(query)
      if (value) headers[header] = value
    }
    return {
      sourceUrl,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    }
  } catch {
    return null
  }
}

/**
 * 在线解析 Kazumi 地址：有 sourceMeta 时实时重解析（开关才能即时切换），
 * 失败或旧影片回退物化 URL 并按开关包装/解包；代理只由 movie.serverProxy 决定
 */
export async function resolveKazumiOnline(
  movie: Movie,
  recoverySourceUrl?: string
): Promise<ResolvedMovieSource> {
  const meta = movie.sourceMeta
  const wantProxy = movie.serverProxy === true
  // sourceId 与 episode 同时存在即可重解析，sourceType 已限定为 kazumi
  const canResolve =
    !!meta &&
    'sourceId' in meta &&
    !!meta.sourceId &&
    'episode' in meta &&
    !!meta.episode

  if (canResolve) {
    try {
      const resolved = await resolveKazumiEpisode(meta.sourceId, meta.episode)
      return {
        noProxyFallback: usesDirectMedia(movie),
        sourceUrl: wantProxy
          ? buildAntileechProxyUrl('kazumi', resolved.url, resolved.headers, {
              force: true,
              relative: true,
            })
          : resolved.url,
        audioUrl: undefined,
        format: (resolved.format as MediaFormat | undefined) ?? movie.format,
        videoCodec: undefined,
        audioCodec: undefined,
        duration: movie.duration ?? 0,
        headers: undefined,
        reusedRecoveryUrl: false,
        playsvideoEnabled: movie.playsvideoEnabled !== false,
      }
    } catch (err) {
      console.warn(
        '[movie-source-resolver] Kazumi 源重解析失败，回退添加时物化的 URL:',
        err
      )
    }
  }

  // 回退：物化 URL 与开关一致时原样播放，否则就地包装或解包
  // 恢复场景优先用后端回传的最近 URL
  const baseUrl = recoverySourceUrl || movie.url
  const stored = parseKazumiProxyUrl(baseUrl)
  const innerUrl = stored?.sourceUrl ?? baseUrl
  // 开中转时重新包装并复用旧地址的防盗链头
  // 避免缺 Referer 被源站拒绝
  const sourceUrl = wantProxy
    ? buildAntileechProxyUrl('kazumi', innerUrl, stored?.headers, {
        force: true,
        relative: true,
      })
    : innerUrl

  return {
    noProxyFallback: usesDirectMedia(movie),
    sourceUrl,
    audioUrl: undefined,
    format: movie.format || detectMediaFormat(sourceUrl),
    videoCodec: undefined,
    audioCodec: undefined,
    duration: movie.duration ?? 0,
    headers: undefined,
    reusedRecoveryUrl: false,
    playsvideoEnabled: movie.playsvideoEnabled !== false,
  }
}

/** 从旧物化的 AniCh 代理 URL 还原源直链与 headers，非代理地址返回 null */
function parseAnichProxyUrl(
  url: string
): { sourceUrl: string; headers?: Record<string, string> } | null {
  try {
    const parsed = new URL(url, 'http://local.invalid')
    if (!/\/api\/stream\/anich\/proxy$/.test(parsed.pathname)) return null
    const sourceUrl = parsed.searchParams.get('url')
    if (!sourceUrl) return null
    const headers: Record<string, string> = {}
    for (const [query, header] of [
      ['referer', 'Referer'],
      ['userAgent', 'User-Agent'],
      ['origin', 'Origin'],
      ['cookie', 'Cookie'],
    ] as const) {
      const value = parsed.searchParams.get(query)
      if (value) headers[header] = value
    }
    return {
      sourceUrl,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    }
  } catch {
    return null
  }
}

/**
 * 在线解析 AniCh 地址：有 sourceMeta 时实时重解析（线路会过期，开关也要即时切换），
 * 失败或旧影片回退物化 URL 并按开关包装/解包；代理只由 movie.serverProxy 决定
 */
export async function resolveAnichOnline(
  movie: Movie,
  recoverySourceUrl?: string
): Promise<ResolvedMovieSource> {
  const meta = movie.sourceMeta
  const wantProxy = movie.serverProxy === true
  const canResolve =
    !!meta &&
    'sourceId' in meta &&
    !!meta.sourceId &&
    'episode' in meta &&
    !!meta.episode

  if (canResolve) {
    try {
      const lineId =
        'kind' in meta && meta.kind === 'anich'
          ? (meta as AnichSourceMeta).lineId
          : undefined
      const resolved = await resolveAnichEpisode(
        meta.sourceId,
        meta.episode,
        lineId
      )
      return {
        noProxyFallback: usesDirectMedia(movie),
        sourceUrl: wantProxy
          ? buildAntileechProxyUrl('anich', resolved.url, resolved.headers, {
              force: true,
              relative: true,
            })
          : resolved.url,
        audioUrl: undefined,
        format: (resolved.format as MediaFormat | undefined) ?? movie.format,
        videoCodec: undefined,
        audioCodec: undefined,
        duration: movie.duration ?? 0,
        headers: undefined,
        reusedRecoveryUrl: false,
        playsvideoEnabled: movie.playsvideoEnabled !== false,
      }
    } catch (err) {
      console.warn(
        '[movie-source-resolver] AniCh 源重解析失败，回退添加时物化的 URL:',
        err
      )
    }
  }

  const baseUrl = recoverySourceUrl || movie.url
  const stored = parseAnichProxyUrl(baseUrl)
  const innerUrl = stored?.sourceUrl ?? baseUrl
  const sourceUrl = wantProxy
    ? buildAntileechProxyUrl('anich', innerUrl, stored?.headers, {
        force: true,
        relative: true,
      })
    : innerUrl

  return {
    noProxyFallback: usesDirectMedia(movie),
    sourceUrl,
    audioUrl: undefined,
    format: movie.format || detectMediaFormat(sourceUrl),
    videoCodec: undefined,
    audioCodec: undefined,
    duration: movie.duration ?? 0,
    headers: undefined,
    reusedRecoveryUrl: false,
    playsvideoEnabled: movie.playsvideoEnabled !== false,
  }
}

/**
 * 在线解析 HPP 插件源；每次都重新取流，不缓存也不复用 recovery 旧地址；
 * 代理只由 movie.serverProxy 决定
 */
export async function resolveHghubOnline(
  movie: Movie
): Promise<ResolvedMovieSource> {
  const meta = movie.sourceMeta
  if (!meta || !('kind' in meta) || meta.kind !== 'hghub') {
    throw new Error(t('插件源影片元数据缺失，请重新添加该影片'))
  }

  const resolved = await resolveHghubEpisode(meta.plugin, {
    mediaId: meta.mediaId,
    episodeId: meta.episodeId,
    playlistId: meta.playlistId,
  })

  const finalUrl =
    movie.serverProxy === true
      ? buildAntileechProxyUrl('hghub', resolved.url, resolved.headers, {
          force: true,
          relative: true,
        })
      : resolved.url

  return {
    noProxyFallback: usesDirectMedia(movie),
    sourceUrl: finalUrl,
    audioUrl: undefined,
    format: (resolved.format as MediaFormat | undefined) ?? movie.format,
    videoCodec: undefined,
    audioCodec: undefined,
    duration: movie.duration ?? 0,
    headers: undefined,
    reusedRecoveryUrl: false,
    playsvideoEnabled: movie.playsvideoEnabled !== false,
  }
}

/**
 * 在线解析 CMS 直链：每次播放经 sourceMeta 实时解析（服务端 6min 缓存）；
 * 代理只由 movie.serverProxy 决定，关闭时直连源站
 * @throws sourceMeta 缺失或解析失败
 */
export async function resolveCmsOnline(
  movie: Movie
): Promise<ResolvedMovieSource> {
  const meta = movie.sourceMeta as CmsSourceMeta | null
  if (!meta || !('vodId' in meta) || !meta.vodId) {
    throw new Error(t('采集源影片元数据缺失，请重新添加该影片'))
  }

  const resolved = await resolveCmsEpisode(meta.sourceId, {
    vodId: meta.vodId,
    playFromIndex: meta.playFromIndex,
    episodeIndex: meta.episodeIndex,
  })

  // 代理仅由 movie.serverProxy 决定，不自动回退代理
  const finalUrl =
    movie.serverProxy === true
      ? buildAntileechProxyUrl('cms', resolved.url, resolved.headers, {
          force: true,
          relative: true,
        })
      : resolved.url

  return {
    noProxyFallback: usesDirectMedia(movie),
    sourceUrl: finalUrl,
    audioUrl: undefined,
    format: resolved.format as MediaFormat | undefined,
    videoCodec: undefined,
    audioCodec: undefined,
    duration: movie.duration ?? 0,
    headers: undefined,
    reusedRecoveryUrl: false,
    playsvideoEnabled: movie.playsvideoEnabled !== false,
  }
}

/**
 * 解析影片播放源：B站 在线解析或复用恢复 URL；ani-subs、CMS、Kazumi、HPP 每次重新解析；
 * 直链挂载实时取新鲜 URL，其余源直接用影片字段
 * @throws 在线解析失败且无旧 URL 可复用
 */
export async function resolveMovieSource({
  movie,
  sourceType,
  recovery,
  onProgress,
}: ResolveMovieSourceOptions): Promise<ResolvedMovieSource> {
  if (sourceType === 'bilibili') {
    if (recovery?.sourceUrl) {
      // B站 不需要前端 headers；recovery.headers 可能来自旧的非 B站 源，须清除
      // 否则 resolveProxyUrl 会把 MP4 直链包装成服务器代理
      if (recovery.headers && Object.keys(recovery.headers).length > 0) {
        console.warn(
          '[movie-source-resolver] B站 recovery 路径中清除非 B站 headers:',
          recovery.headers
        )
      }
      return {
        sourceUrl: recovery.sourceUrl,
        audioUrl: recovery.audioUrl,
        format: recovery.format,
        videoCodec: recovery.videoCodec,
        audioCodec: recovery.audioCodec,
        cid: recovery.cid,
        duration: recovery.duration ?? movie.duration ?? 0,
        currentQn: recovery.currentQn ?? movie.currentQn,
        acceptQuality: recovery.acceptQuality ?? movie.acceptQuality,
        headers: undefined,
        reusedRecoveryUrl: true,
      }
    }
    return resolveBilibiliOnline(movie, onProgress)
  }

  if (sourceType === 'twitch') {
    // Twitch 直播与往期直播：usher 地址都带 sig/token 签名（约 4 小时），
    // 每次播放都重新解析。recovery 的旧地址一律不复用——它大概率已经过期，
    // 复用只会让播放器对着 403 的分片反复重连。
    const live = await resolveTwitchLive(movie.url, { movieId: movie.id })

    // 往期直播是点播：有时长、可 seek，isLive 必须为 false，
    // 否则播放器会按直播处理（不显示进度条、不允许拖动）。
    if (live.isVod) {
      if (!live.videoUrl) {
        throw new Error(live.message || t('往期直播解析失败'))
      }
      return {
        sourceUrl: live.videoUrl,
        format: 'hls',
        duration: live.duration ?? movie.duration ?? 0,
        headers: undefined,
        reusedRecoveryUrl: false,
        isLive: false,
        liveDirect: movie.serverProxy === false,
      }
    }

    if (live.liveStatus !== 1 || !live.videoUrl) {
      throw new Error(live.message || t('主播当前未开播，请开播后再播放'))
    }

    // 线路（复用 B站 直播的影片级开关 movie.serverProxy）：
    // - 默认中转：主清单 CORS 只回显 https://www.twitch.tv，浏览器跨域必败，
    //   必须由后端转发并注入正确头；
    // - CLI：各端本地代理自己拉流，服务器零出口带宽。
    //
    // 这里只表达「想走 CLI」，不在这里包装 URL：包装必须按端做（房主广播的
    // 是 CDN 原地址，包成 127.0.0.1 别人打不开），统一由 useVideoSource
    // 在 attach 前处理。本机没有 CLI 时它会自动把 liveDirect 改回 false。
    return {
      sourceUrl: live.videoUrl,
      format: 'hls',
      duration: 0,
      headers: undefined,
      reusedRecoveryUrl: false,
      isLive: true,
      liveDirect: movie.serverProxy === false,
    }
  }

  if (sourceType === 'anime') {
    return resolveAnimeOnline(movie)
  }

  if (sourceType === 'cms') {
    return resolveCmsOnline(movie)
  }

  if (sourceType === 'kazumi') {
    return resolveKazumiOnline(movie, recovery?.sourceUrl)
  }

  if (sourceType === 'anich') {
    return resolveAnichOnline(movie, recovery?.sourceUrl)
  }

  if (sourceType === 'hghub') {
    return resolveHghubOnline(movie)
  }

  // server-files 按当前客户端重建相对代理 URL，避免旧记录里的绝对地址对外网观众不可达
  if (sourceType === 'server-files' && movie.path) {
    const format = movie.format || detectMediaFormat(movie.path)
    return {
      sourceUrl: buildServerFileProxyUrl(movie.path, movie.id),
      audioUrl: movie.audioUrl,
      format,
      videoCodec: movie.videoCodec,
      audioCodec: movie.audioCodec,
      cid: movie.cid,
      duration: movie.duration || 0,
      currentQn: movie.currentQn,
      acceptQuality: movie.acceptQuality,
      headers: undefined,
      reusedRecoveryUrl: false,
      playsvideoEnabled: movie.playsvideoEnabled !== false,
    }
  }

  // Refresh Emby capabilities and credentials at playback time; also repairs stale HLS snapshots.
  if (sourceType === 'emby' || sourceType === 'jellyfin') {
    const source = await getEmbyApiMovieSource(
      sourceType,
      movie.id,
      getEmbyMediaSourceId(movie.url),
      movie.directLink === true
    )
    const sourceUrl = movie.directLink
      ? source.resolvedDirectUrl || source.directUrl
      : source.streamUrl
    if (!sourceUrl) throw new Error(t('未取得影片播放地址'))
    return {
      sourceUrl,
      format: source.format,
      audioCodec: source.audioCodec ?? undefined,
      duration: source.duration || movie.duration || 0,
      reusedRecoveryUrl: false,
      playsvideoEnabled: movie.playsvideoEnabled !== false,
      noProxyFallback: movie.directLink === true,
    }
  }

  // format 从 URL 扩展名推断；MKV 一律走 playsvideo 引擎，失败不回退原生播放
  // 挂载直链模式直连失败不回退服务器代理
  // openlist/webdav 直链影片播放时向后端实时解析新鲜直链（签名会过期），失败回退固化 URL
  let effectiveUrl = movie.url
  if (
    movie.directLink === true &&
    (sourceType === 'openlist' || sourceType === 'webdav') &&
    movie.serverUrl &&
    movie.path
  ) {
    try {
      effectiveUrl = await resolveMovieDirectUrl(movie.id)
    } catch (err) {
      console.warn(
        '[movie-source-resolver] 实时直链解析失败，回退影片记录 URL:',
        err
      )
    }
  }
  // 格式优先按挂载路径扩展名推断：签名直链形如 /d/<hash>?sign=... 不带扩展名，
  // 旧数据写死的 mp4 会把 MKV/HLS 路由到错误引擎；无路径的源再回退格式字段/URL
  const pathFormat = movie.path ? detectMediaFormat(movie.path) : 'unknown'
  const inferredFormat =
    pathFormat !== 'unknown'
      ? pathFormat
      : movie.format || detectMediaFormat(effectiveUrl)

  return {
    sourceUrl: effectiveUrl,
    audioUrl: movie.audioUrl,
    format: inferredFormat,
    videoCodec: movie.videoCodec,
    audioCodec: movie.audioCodec,
    cid: movie.cid,
    duration: movie.duration || 0,
    currentQn: movie.currentQn,
    acceptQuality: movie.acceptQuality,
    headers: undefined,
    reusedRecoveryUrl: false,
    playsvideoEnabled: movie.playsvideoEnabled !== false,
    // 挂载直链与关闭中转均禁止播放器包装为服务端代理
    noProxyFallback: usesDirectMedia(movie),
  }
}
