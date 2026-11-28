/**
 * 影片播放源解析器（从 useWatchTogether.loadMovie 抽取）。
 *
 * 将「影片记录 → 可 attach 的播放源字段」的决策逻辑收敛为纯数据函数：
 * - B站 源：在线解析 playurl（带解析进度回调）；
 * - 房主刷新恢复（recovery）且旧 URL 可用：优先复用旧 URL，
 *   标记 reusedRecoveryUrl，attach 失败时由调用方回退到在线解析；
 * - 其他源（webdav / ftp / url 等）：直接使用影片记录字段。
 *
 * 本模块不触碰 React 状态 / store / message，所有副作用留在调用方。
 */
import type { Movie } from '@/store/roomStore'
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
import { useCliAgentStore } from '@/store/cliAgentStore'
import { getBilibiliParseOptions } from '@/modules/bilibili/parseOptions'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import type { QualityOption } from './resolveSource'
import { buildServerFileProxyUrl } from '@/modules/server-files/serverFilesApi'
import { resolveMovieDirectUrl } from '@/modules/direct-link/directLinkApi'
import { resolveAniSubsEpisode } from '@/modules/anisubs'
import { resolveKazumiEpisode } from '@/modules/kazumi/api'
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
  /**
   * true 表示本次复用了 recovery 中的旧 URL（未在线解析）。
   * attach 失败（通常 403/404 deadline 过期）时调用方应回退到
   * resolveBilibiliOnline 重新解析后重试。
   */
  reusedRecoveryUrl: boolean
  /**
   * 影片级浏览器播放引擎（playsvideo）开关（添加影片时设置）。
   * false 时强制原生直连播放（唯一门控，原生失败不回退管线）。
   */
  playsvideoEnabled?: boolean
  /**
   * 挂载直链模式（movie.directLink）：直连失败不回退服务器代理，
   * 直接向用户提示错误，保持"源站直传、服务器零媒体流量"的直链语义。
   */
  noProxyFallback?: boolean
  /**
   * 直播源标记（B站 直播间）：sourceUrl 是直播 FLV/HLS 长连接，
   * duration 恒为 0，一起看侧按直播处理（不 seek、不做进度校正）。
   */
  isLive?: boolean
  /**
   * 直播线路 CLI（movie.serverProxy !== true）：媒体流由各端本地 CLI 直连
   * B站 CDN（浏览器直连会被防盗链拒，见 useVideoSource），
   * 不经服务器中转。观众数越多省下的服务器出口带宽越多。
   */
  liveDirect?: boolean
}

export interface ResolveMovieSourceOptions {
  movie: Movie
  /** 归一化后的源类型（movie.sourceType 中 'mp4' 已映射为 'url'） */
  sourceType: string
  /** 恢复信息；仅当 currentMovieId 与影片匹配时由调用方传入 */
  recovery?: RecoverySourceInfo | null
  /** B站 在线解析进度回调 */
  onProgress?: (step: string, message: string) => void
}

/**
 * 将 CLI 代理 URL 归一化为本地 127.0.0.1 地址。
 *
 * 本地 CLI 的 HTTP 服务始终运行在当前机器上，浏览器应直接请求 127.0.0.1。
 * 某些旧版 CLI 或网络环境下，后端下发的 proxyUrl 可能携带公网/内网 host，
 * 统一替换 hostname 为 127.0.0.1 可防止浏览器跨域拦截。
 */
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
 * 获取当前可用的 CLI 代理 URL。
 *
 * CLI 代理在服务器上全局注册（不绑定房间）：cliAgentStore.agents 由
 * useCliAgent 订阅 socket 全局广播填充，并已按用户名过滤归属，此处直接
 * 取第一个即可。不再强制要求 localOnline（本地健康检查通过）：健康检查
 * 可能因 CORS、网络抖动或浏览器安全策略暂时失败，但 CLI 的 HTTP 服务
 * 实际可用。如果 HTTP 服务确实不可用，resolveBilibiliViaCli 的 fetch
 * 会失败并报错。
 */
export function getActiveCliProxyUrl(): string | null {
  const { agents } = useCliAgentStore.getState()
  if (agents.length === 0) return null
  return normalizeLocalCliProxyUrl(agents[0].proxyUrl)
}

/**
 * 当前 CLI 选择的解析来源。
 *
 * host：服务端用房主的 B站 身份解析，观众自己不需要登录（媒体流仍由
 * 本地 CLI 直连 CDN 转发，不占服务器带宽）。
 * local：CLI 用本机 Cookie 解析，少一次服务端往返、首帧更快。
 *
 * 旧版 CLI 不上报 resolveSource —— 按 local 处理，避免升级服务端后
 * 把老用户的画质静默降级成房主账号的档位。
 */
export function getActiveCliResolveSource(): 'host' | 'local' {
  const { agents } = useCliAgentStore.getState()
  return agents[0]?.resolveSource === 'host' ? 'host' : 'local'
}

/**
 * 计算 B站 影片的 CLI 代理解析决策（纯数据，不代为抛错）。
 *
 * CLI 代理在服务器全局注册，getActiveCliProxyUrl 取第一个可用代理地址；
 * cliOnly（仅允许 CLI 模式）或影片级 CLI 启用时返回该地址，否则返回 null
 * （走服务器端解析）。cliOnly 但 CLI 未连接属于「禁止服务器转发媒体流」的
 * 硬约束，各调用点的拦截提示文案不同，故本函数只返回决策，抛错交由调用方。
 */
export function resolveBilibiliCliProxyDecision(movie: Movie): {
  cliOnly: boolean
  proxyUrl: string | null
  cliEnabled: boolean
  /** CLI 选择「房主直链」：解析走服务端房主身份，CLI 只负责转发 */
  hostResolve: boolean
} {
  const { cliEnabled } = getBilibiliParseOptions(movie.id)
  const cliOnly = movie.cliOnly === true
  const proxyUrl = cliOnly || cliEnabled ? getActiveCliProxyUrl() : null
  const hostResolve = !!proxyUrl && getActiveCliResolveSource() === 'host'
  return { cliOnly, proxyUrl, cliEnabled, hostResolve }
}

/**
 * 判断影片是否为 B站 PGC 内容（番剧 / 影视）。
 *
 * PGC 影片的 url 为 bangumi ep/ss 链接，或分集列表（pages）带 epId
 * （UGC 普通 UP 主视频的分 P 无 epId 字段）。用于「仅允许 CLI 模式」
 * 开关的显示与执行范围限定——UGC MP4 直链免防盗链可直连，不存在
 * PGC 强制 B站 Referer 防盗链导致的必然代理问题。
 */
export function isBilibiliPgcMovie(
  movie: Pick<Movie, 'url' | 'pages'> | null | undefined
): boolean {
  if (!movie) return false
  if (/bangumi\/play\/(ep|ss)\d+|ep_id=\d+/i.test(movie.url)) return true
  return !!movie.pages?.some((p) => p.epId != null)
}

/**
 * 获取影片实际生效的 MP4 偏好（感知 CLI 连接状态与系统默认参数）。
 *
 * CLI 已启用且本地代理已连接：强制 DASH 高画质代理路径（preferMp4=false）。
 * CLI 已启用但本地代理未连接：回退服务器 MP4 直链（preferMp4=true），
 * 不抛错也不回退服务器 DASH（用户指定语义：CLI 未连接就回退 MP4）。
 *
 * CLI 未启用时：服务器端 DASH 被禁用（dashDisabled）强制 MP4；
 * 影片已有显式解析配置按配置走；未显式配置时回退管理员基础设置的
 * 默认解析参数（普通视频 bilibiliDefaultParseMode / 番剧影视
 * bilibiliPgcDefaultMode，经 public-settings 下发，观众端同样生效）。
 */
export function getEffectivePreferMp4(movieId: number): boolean {
  const parsePrefs = getBilibiliParseOptions(movieId)
  const { preferMp4, cliEnabled } = parsePrefs
  if (cliEnabled) {
    // CLI 已启用：已连接走 CLI DASH，未连接回退服务器 MP4
    return getActiveCliProxyUrl() ? false : true
  }
  // CLI 未启用：检查服务器端是否禁用了 DASH
  const settings = useSystemSettingsStore.getState()
  if (settings.dashDisabled) {
    return true
  }
  // 影片已有显式解析配置：按配置走
  if (parsePrefs.configured) {
    return preferMp4
  }
  // 未显式配置：按管理员基础设置的默认解析参数兜底
  // （PGC 走番剧/影视默认模式，普通视频走普通默认模式；
  // cliOnly 在此处仅映射 preferMp4=true——实际媒体路径由
  // Movie.cliOnly 物化后的强制 CLI 分支决定，不经过本函数）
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

/**
 * B站 解析结果短 TTL 缓存。
 *
 * B站 playurl 解析涉及上游多跳请求，房主反复重载 / 观众加入 / 清晰度重试
 * 都会触发全量解析。B站 CDN URL 官方有效期约 2-3 小时，分钟级缓存完全安全。
 * 缓存 key 含 qn / preferMp4 / CLI 代理地址，任一维度变化自动失效。
 */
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
  cliHost: boolean
): string {
  return `${movieId}|${qn ?? '-'}|${preferMp4 ? 'mp4' : 'dash'}|${
    cliProxyUrl ?? 'server'
  }|${useHostCookie ? 'host' : 'self'}|p${page ?? '-'}|${
    cliHost ? 'clihost' : 'cliself'
  }`
}

/** 强制绕过缓存时（旧 URL 已失败），清掉该影片的全部缓存条目避免膨胀 */
function purgeBilibiliResolveCache(movieId: number): void {
  const prefix = `${movieId}|`
  for (const key of Array.from(bilibiliResolveCache.keys())) {
    if (key.startsWith(prefix)) bilibiliResolveCache.delete(key)
  }
}

/**
 * 在线解析 B站 视频 playurl。
 * 独立导出供「复用旧 URL 失败后的回退重新解析」复用。
 *
 * 若该影片启用了 CLI 代理且本地 CLI 在线，则通过 CLI 使用用户自己的 Cookie
 * 解析高画质地址；否则回退到服务端解析。
 *
 * CLI 已启用但本地未连接时：不抛错中断播放，回退服务器端 MP4 直链解析
 * （getEffectivePreferMp4 已按连接状态返回 true），一起看/一起听同语义。
 *
 * 结果带 5 分钟 TTL 缓存；forceRefresh 为 true 时绕过缓存并清空旧条目
 * （用于复用旧 URL 失败后的强制重新解析——缓存的正是刚失败的 URL）。
 */
export async function resolveBilibiliOnline(
  movie: Movie,
  onProgress?: (step: string, message: string) => void,
  options?: {
    preferMp4?: boolean
    forceRefresh?: boolean
    /**
     * UGC 多 P 视频的目标分 P 序号。切分 P 后 movie.url 不变（仍为 BV 链接），
     * 服务器解析必须显式传 page 才能定位目标分 P；CLI 分支按 movie.cid
     * 定位（切 P 时 movie.cid 已同步），无需此参数。
     * 缓存 key 含 page 维度，不同分 P 的解析结果互不命中。
     */
    page?: number
    /**
     * 服务器解析是否以影片所属房间房主的 B站 Cookie 身份执行（后端按
     * movieId 查 Room.ownerUserId）。默认 true：所有播放路径的重解析
     * 统一锚定房主，房主为大会员时会员专享集始终拿到完整内容，观众
     * 身份不再参与服务器解析。走本地 CLI 时不受影响（CLI 始终用观众
     * 自己 CLI 配置的 Cookie）。显式传 false 可退回请求者自身身份。
     */
    useHostCookie?: boolean
  }
): Promise<ResolvedMovieSource> {
  // 直播间影片：URL 里只有房间号，走独立的直播取流接口。
  //
  // 不缓存解析结果：直播地址带签名有效期，且每次开播/换流都会变，
  // 复用旧地址只会让播放器对着已结束的流反复重连。
  const liveRoomId = extractLiveRoomId(movie.url)
  if (liveRoomId > 0) {
    const live = await resolveBilibiliLive(movie.url, {
      // 与点播同语义：用房主的 B站 身份取流（大会员能拿到原画）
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
      // 线路由影片级开关决定（默认 CLI）：直播每个观众各拉一条流，
      // 走本机 CLI 时服务器出口带宽归零。
      //
      // B站直播 CDN 有防盗链（Referer/Origin 必须是 live.bilibili.com），
      // 浏览器直连必被拒，所以「不经服务器」这条线路只能由 CLI 代理实现：
      // 这里仍返回 CDN 原地址，由播放层（useVideoSource）按每端自己的 CLI
      // 包装——绝不能把 127.0.0.1 地址广播出去。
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
  // CLI 已启用：已连接走 CLI DASH；未连接由 getEffectivePreferMp4
  // 返回 true，回退服务器 MP4 直链
  const effectivePreferMp4 =
    options?.preferMp4 ?? getEffectivePreferMp4(movie.id)
  const forceDash = (cliEnabled || cliOnly) && !!proxyUrl

  if (cliEnabled && !proxyUrl) {
    console.warn(
      '[movie-source-resolver] CLI 已启用但本地代理未连接，回退服务器 MP4 解析'
    )
  }

  const forceRefresh = options?.forceRefresh === true
  // 自动解析不携带 qn（undefined）：服务端 / CLI 按账号权限默认清晰度
  // （会员 120 / 普通 80）请求，B站会降级授予权限内最高档（实测 120→80，
  // 即 1080P）。固定携带 movie.currentQn 会因历史降级值（如 64）永久固化
  // 低清晰度——B站对低 qn 请求只回对应档位轨道（响应中更高档轨道会被
  // 服务端按 qn 过滤掉）。用户手动切档走 useBilibiliQuality.applyQualityChange
  // （显式 qn，写回 currentQn），不经过本函数。
  const requestedQn: number | undefined = undefined
  const useHostCookie = options?.useHostCookie !== false
  const cacheKey = buildBilibiliResolveCacheKey(
    movie.id,
    requestedQn,
    effectivePreferMp4,
    proxyUrl,
    useHostCookie,
    options?.page ?? null,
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
    // 房主直链：服务端用房间房主的 B站 身份解析（观众自己不需要登录），
    // 拿到 CDN 地址后再包装成本地 CLI 代理——媒体流由 CLI 直连 CDN，
    // 服务器只承担一次元数据解析，零媒体流量。
    //
    // skipCdnCheck：媒体流由观众本机拉取，机房侧探测结果不代表用户网络，
    // 否则会因机房到某些 CDN 节点不通而误降级成 MP4。
    const resolved = await resolveBilibiliWithOptions(
      movie.url,
      requestedQn,
      onProgress,
      {
        preferMp4: effectivePreferMp4,
        forceDash,
        movieId: movie.id,
        page: options?.page,
        cliHost: true,
        skipCdnCheck: true,
      }
    )
    resolvedSource = mapResolvedSourceToMovieSource(
      wrapResolvedSourceWithCliProxy(proxyUrl, resolved),
      movie
    )
  } else if (proxyUrl && bvid && movie.cid) {
    const resolved = await resolveBilibiliViaCli(
      proxyUrl,
      bvid,
      movie.cid,
      requestedQn,
      effectivePreferMp4,
      forceDash
    )
    resolvedSource = mapResolvedSourceToMovieSource(resolved, movie)
  } else {
    const resolved = await resolveBilibiliWithOptions(
      movie.url,
      requestedQn,
      onProgress,
      {
        preferMp4: effectivePreferMp4,
        // PGC ep 链接无法走 CLI 的 bvid 分支，服务器 fallback 同样锚定房主
        movieId: useHostCookie ? movie.id : undefined,
        // UGC 多 P：按目标分 P 解析（切 P 后 movie.url 不变）
        page: options?.page,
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
 * 在线解析 ani-subs 番剧源播放地址。
 *
 * ani-subs 的视频地址通常带 token/signature，短期有效（几分钟到几小时）。
 * 每次播放（含刷新恢复）都通过 sourceMeta 重新解析，确保使用最新地址。
 *
 * 防盗链处理：是否走服务器代理完全由影片级「服务器中转」开关
 * （movie.serverProxy）决定——开启时包装为后端代理 URL（携带 Referer/UA
 * 等防盗链参数），关闭时一律直连源站（即使源返回防盗链 headers，
 * 浏览器无法为 video.src 设置 Referer/UA，带防盗链的源不开中转无法播放）。
 *
 * @throws sourceMeta 缺失或解析失败时抛错
 */
export async function resolveAnimeOnline(
  movie: Movie
): Promise<ResolvedMovieSource> {
  if (!movie.sourceMeta || !('episode' in movie.sourceMeta)) {
    throw new Error(t('番剧源元数据缺失，请重新添加该番剧'))
  }

  const { sourceId, episode } = movie.sourceMeta
  const resolved = await resolveAniSubsEpisode(sourceId, episode)

  // 代理决策：仅由服务器中转模式（movie.serverProxy）决定，不自动兜底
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

/**
 * 解析旧记录里已物化的 Kazumi 服务器中转地址。
 *
 * 返回其中的源站直链与防盗链 headers（Referer/UA/Origin/Cookie），非代理地址
 * 返回 null。没有 sourceMeta 的旧影片只能靠它实现「关中转还原直链 / 开中转
 * 重新包装」，同时保住重新包装时需要的防盗链头（丢了会被源站 403）。
 */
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
 * 在线解析 Kazumi 番剧源播放地址。
 *
 * 新添加的 Kazumi 影片会落 sourceMeta（sourceId + episode），播放时用它
 * 调后端 /kazumi/resolve 重新解析（后端 6min 缓存 + 单飞去重），这样：
 * - 服务器中转开关切换后能重新拿到带防盗链 headers 的最新直链；
 * - 旧地址过期后也能自愈。
 *
 * 重解析失败 / 没有元数据（旧版本添加的影片）时回退添加时物化的 movie.url：
 * 依据开关只在「代理包装 / 解包」之间切换，保持与旧行为一致又不至于让开关失效。
 *
 * 防盗链处理与 ani-subs / CMS 同语义：是否走服务器代理完全由影片级
 * 「服务器中转」开关（movie.serverProxy）决定，不自动兜底；代理地址一律
 * 用相对路径构造，让每个客户端都访问自己可达的同源后端。
 */
export async function resolveKazumiOnline(
  movie: Movie,
  recoverySourceUrl?: string
): Promise<ResolvedMovieSource> {
  const meta = movie.sourceMeta
  const wantProxy = movie.serverProxy === true
  // `kind` 判别字段是后加的，更早落库的 Kazumi 影片只有 sourceId + episode，
  // 两者都视为可重解析（sourceType 已限定为 kazumi，不会与 CMS 元数据混淆）。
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

  // 回退：物化 URL 与开关语义已一致时原样播放，不一致时就地包装/解包。
  // 刷新恢复场景优先用后端回传的最近一次 URL（比添加时固化的更新鲜）。
  const baseUrl = recoverySourceUrl || movie.url
  const stored = parseKazumiProxyUrl(baseUrl)
  const innerUrl = stored?.sourceUrl ?? baseUrl
  // 开中转时按当前服务端重新包装（旧地址可能指向添加者当时的 origin），
  // 并复用旧地址里的防盗链头，避免重复套代理后又因缺 Referer 被源站拒绝。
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

/**
 * 在线解析 HPP 插件源播放地址。
 *
 * 插件每次 resolvePlayback 都会重新取流（直链短时效 + 防盗链），所以**不缓存**
 * 也不复用 recovery 里的旧地址：HPP 的 id 是「再去问一次」的凭证，不是地址本身。
 * page 流（只有播放页）在后端就已交给解析器插件处理，这里拿到的永远可直接播放。
 *
 * 防盗链与其它数据源同语义：是否走服务器代理只由影片级「服务器中转」开关决定。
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
 * 在线解析 CMS 采集源播放地址。
 *
 * 采集站直链普遍短时效且常带 Referer/UA 防盗链，每次播放（含刷新恢复）
 * 都通过 sourceMeta 调用后端 /cms/resolve 实时解析（6min 服务端缓存）。
 * 是否走服务器代理完全由影片级「服务器中转」开关（movie.serverProxy）
 * 决定——开启时统一包装为后端 /cms/proxy 代理 URL，关闭时一律直连
 * （即使源返回防盗链 headers，浏览器无法设置 Referer/UA，不开中转无法播放）。
 *
 * @throws sourceMeta 缺失或解析失败时抛错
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

  // 代理决策：仅由服务器中转模式（movie.serverProxy）决定，不自动兜底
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
 * 解析影片的播放源。
 *
 * - B站 源：在线解析 playurl（带解析进度回调）；
 * - ani-subs 番剧源：通过 sourceMeta 在线解析（URL 短期有效，每次重新解析）；
 * - Kazumi 番剧源：有 sourceMeta 时实时重解析（服务器中转开关才能即时切换），
 *   无元数据的旧影片回退物化 URL 并按开关包装/解包；
 * - CMS 采集源：通过 sourceMeta 实时解析（直链短时效/防盗链，每次重新解析）；
 * - 房主刷新恢复（recovery）且旧 URL 可用：优先复用旧 URL，
 *   标记 reusedRecoveryUrl，attach 失败时由调用方回退到在线解析；
 * - openlist/webdav 直链影片：播放时向后端实时解析新鲜直链
 *   （后端短 TTL 缓存），失败回退固化 movie.url；
 * - 其他源（webdav / ftp / url 等）：直接使用影片记录字段。
 *
 * @throws 在线解析失败且无旧 URL 可复用时抛错（调用方决定提示与重试策略）
 */
export async function resolveMovieSource({
  movie,
  sourceType,
  recovery,
  onProgress,
}: ResolveMovieSourceOptions): Promise<ResolvedMovieSource> {
  if (sourceType === 'bilibili') {
    // 恢复场景且旧 URL 可用：直接复用，跳过在线解析
    if (recovery?.sourceUrl) {
      // B站 源的防盗链由服务器代理（m4s）或直连（MP4）处理，不需要前端 headers。
      // recovery.headers 可能来自旧的非 B站 源（如 anime），复用时必须清除，
      // 否则 resolveProxyUrl 会因 hasHeaders=true 将 MP4 直链包装为服务器代理 URL。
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

  if (sourceType === 'anime') {
    // ani-subs 番剧源：URL 短期有效，每次播放都通过 sourceMeta 重新解析
    // recovery 场景下也强制重新解析，因为旧 URL 大概率已过期
    return resolveAnimeOnline(movie)
  }

  if (sourceType === 'cms') {
    // CMS 采集源：直链短时效/防盗链，每次播放都通过 sourceMeta 实时重解析
    // recovery 场景同样不复用旧 URL
    return resolveCmsOnline(movie)
  }

  if (sourceType === 'kazumi') {
    // Kazumi 番剧源：有 sourceMeta 时每次播放实时重解析（拿到最新直链 +
    // 防盗链 headers，服务器中转开关才可即时切换）；无元数据回退物化 URL
    return resolveKazumiOnline(movie, recovery?.sourceUrl)
  }

  if (sourceType === 'hghub') {
    // HPP 插件源：必须每次重新解析，recovery 的旧地址一律不复用
    return resolveHghubOnline(movie)
  }

  // 非 B站 源：直接使用影片记录字段（Movie 类型不含 headers，见 roomStore）
  // server-files 源按「当前客户端」重建代理 URL：旧记录可能存的是添加者的
  // 绝对 API 地址，外网/跨域观众无法访问；重建为相对路径后所有客户端都
  // 指向各自可达的同源后端（文件路径保存在 movie.path）。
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

  // Refresh Emby capabilities and expiring credentials at playback time. This
  // also repairs old HLS snapshots when the upstream forbids transcoding.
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

  // 其余源（webdav / openlist / ftp / smb / url 等）：
  // format 兜底从 URL 扩展名自动推断。MKV 无原生快速路径：一律交给
  // playsvideo 引擎处理（见 shouldUsePlaysVideo——浏览器对 MKV 的原生
  // 支持仅限 H.264/AAC 且容错面窄，DTS/AC3 等音轨还需浏览器端转码），
  // 由引擎探测容器/编码后自动选择直通或重封装管线，播放失败**不回退**
  // 原生播放（回退会造成无声或再次失败）。跨域 URL 取流策略由
  // resolvePlaysVideoUrl 决定（默认经服务器代理；挂载直链模式源站直传）。
  // 挂载直链模式（directLink）例外：直连失败不回退服务器代理，直接提示。
  //
  // openlist/webdav 直链影片：播放时向后端实时解析新鲜直链，不使用固化的
  // movie.url——签名直链会过期、源站地址/协议可能随时间变化（对齐 synctv
  // 的 play-time 解析语义；后端 5 分钟 TTL 缓存 + 单飞去重，附赠
  // upgradeDirectUrlValidated 的 https 活性校验）。解析失败回退固化
  // movie.url 保持旧行为（direct-engine 的 http 降级自愈仍然生效）。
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
  const inferredFormat = movie.format || detectMediaFormat(effectiveUrl)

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
    // 挂载直链与数据源关闭中转均禁止播放器重新包装为服务端代理。
    noProxyFallback: usesDirectMedia(movie),
  }
}
