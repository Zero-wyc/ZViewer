import type { ResolvedSource } from './types'
import { getBilibiliVideoView } from './bilibiliApi'
import { registerCliCandidates } from './cliCandidates'
import { t } from '@/i18n'

export { registerCliCandidates } from './cliCandidates'

const BV_REGEX = /BV[0-9A-Za-z]{10}/

/** 从完整 URL 或 BV 号字符串中提取 BV 号 */
export function extractBvid(url: string): string | null {
  if (!url) return null
  const match = url.match(BV_REGEX)
  return match ? match[0] : null
}

/** 提取链接里已选的分 P（?p=3 / &page=3），避免二次弹分集选择 */
export function extractBilibiliPage(url: string): number | undefined {
  if (!url) return undefined
  const match = url.match(/[?&](?:p|page)=(\d+)/i)
  if (!match) return undefined
  const page = Number(match[1])
  return Number.isSafeInteger(page) && page > 0 ? page : undefined
}

/** 提取 PGC 标识（ep/ss）；裸 ep/ss 仅在无 BV/av 上下文且前面非字母数字时认定 */
export function extractBangumiId(
  input: string
): { epId?: number; seasonId?: number } | null {
  if (!input) return null
  const pathMatch = input.match(/bangumi\/play\/(ep|ss)(\d+)/i)
  if (pathMatch) {
    return pathMatch[1].toLowerCase() === 'ep'
      ? { epId: Number(pathMatch[2]) }
      : { seasonId: Number(pathMatch[2]) }
  }
  if (extractBvid(input) || /av\d+/i.test(input)) return null
  const epMatch = input.match(/(?:^|[^a-z0-9])ep(\d+)/i)
  if (epMatch) return { epId: Number(epMatch[1]) }
  const ssMatch = input.match(/(?:^|[^a-z0-9])ss(\d+)/i)
  if (ssMatch) return { seasonId: Number(ssMatch[1]) }
  return null
}

/**
 * 把 URL 包成 CLI 代理地址，由 CLI 注入防盗链请求头；已是代理地址则原样返回。
 * @param options.live 直播加 ref=live 并用 live.bilibili.com 口径，且关总超时避免 60s 掐断
 */
export function buildCliProxyUrl(
  proxyUrl: string,
  targetUrl: string,
  options?: { live?: boolean }
): string {
  const base = proxyUrl.replace(/\/$/, '')
  const proxyPrefix = `${base}/proxy?url=`
  if (targetUrl.startsWith(proxyPrefix)) {
    return targetUrl
  }
  const wrapped = `${proxyPrefix}${encodeURIComponent(targetUrl)}`
  return options?.live ? `${wrapped}&ref=live` : wrapped
}

/** 把解析结果里的视频/音频 URL 重写为 CLI 代理地址，并登记候选 CDN */
export function wrapResolvedSourceWithCliProxy(
  proxyUrl: string,
  resolved: ResolvedSource
): ResolvedSource {
  registerCliCandidates(proxyUrl, resolved)
  return {
    ...resolved,
    videoUrl: buildCliProxyUrl(proxyUrl, resolved.videoUrl),
    audioUrl: resolved.audioUrl
      ? buildCliProxyUrl(proxyUrl, resolved.audioUrl)
      : undefined,
  }
}

interface CliResolveResponse {
  success?: boolean
  message?: string
  /** CLI 错误统一以 {"error":"..."} 返回（http.Error 分支），不带 message 字段 */
  error?: string
  title?: string
  duration?: number
  cid?: number
  videoUrl?: string
  audioUrl?: string
  /** 视频 / 音频轨的候选 CDN 地址（CLI 自己也会缓存，这里用于统一登记）。 */
  videoBackupUrls?: string[]
  audioBackupUrls?: string[]
  videoCodec?: string
  audioCodec?: string
  format?: 'mp4' | 'dash' | string
  loggedIn?: boolean
  vipStatus?: number
  currentQn?: number
  acceptQuality?: Array<{
    id: number
    label: string
    resolution?: string
  }>
  pages?: Array<{
    page: number
    cid: number
    part: string
    duration: number
    epId?: number
    badge?: string
  }>
  currentPage?: number
  /** PGC：当前播放集 ep_id */
  epId?: number
  /** PGC：整季 season_id */
  seasonId?: number
  /** PGC：整季标题（番剧/影视名） */
  seasonTitle?: string
  /** PGC：当前集为试看/预览流 */
  preview?: boolean
}

/** CLI 代理连接失败（网络不可达 / CORS / 进程未启动） */
export class CliConnectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliConnectionError'
  }
}

/** CLI 代理解析失败（后端返回错误或响应数据不完整） */
export class CliResolveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliResolveError'
  }
}

/** CLI 前置查询失败：与 CLI 可用性无关，调用方应静默回退服务器端 */
export class CliPrecheckError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliPrecheckError'
  }
}

/** 分 P → cid 缓存；同一 bvid 的 cid 不变 */
const pageCidCache = new Map<string, number>()

/**
 * 取分 P 的 cid：CLI /resolve 对 UGC 强制要求 cid，首次解析前端还没有，
 * 借后端 view 接口（匿名可查）补齐，避免首解析必然失败一次
 */
async function resolvePageCid(bvid: string, page = 1): Promise<number> {
  const key = `${bvid}#${page}`
  const cached = pageCidCache.get(key)
  if (cached) return cached
  let view: Awaited<ReturnType<typeof getBilibiliVideoView>>
  try {
    view = await getBilibiliVideoView(bvid)
  } catch {
    throw new CliPrecheckError(t('获取视频信息失败，改用服务器端解析'))
  }
  const cid =
    view.pages?.find((p) => p.page === page)?.cid ||
    (page === 1 ? view.cid || view.pages?.[0]?.cid : 0) ||
    0
  if (!cid)
    throw new CliPrecheckError(
      page > 1
        ? t('未取到 P{{page}} 的 cid，改用服务器端解析', { page })
        : t('未取到视频分 P 的 cid，改用服务器端解析')
    )
  // 简单容量上限，避免长时间运行后无限增长
  if (pageCidCache.size >= 200) pageCidCache.clear()
  pageCidCache.set(key, cid)
  return cid
}

/**
 * 通过本地 CLI 代理解析 B站 视频，用用户 Cookie 取高画质地址；成功后把 CDN URL 重写为代理地址。
 * 失败抛 CliConnectionError（网络不可达）或 CliResolveError（解析失败）。
 * @param proxyUrl 本地代理地址  @param bvid BV 号  @param cid 分 P cid  @param qn 清晰度
 * @param preferMp4 优先 MP4  @param forceDash 强制 DASH  @param page 分 P 序号
 */
export async function resolveBilibiliViaCli(
  proxyUrl: string,
  bvid: string,
  cid?: number,
  qn?: number,
  preferMp4?: boolean,
  forceDash?: boolean,
  page?: number
): Promise<ResolvedSource> {
  const base = proxyUrl.replace(/\/$/, '')
  // CLI 缺 cid 会直接 400，首次解析（刚粘贴链接）先补目标 P 的 cid
  const effectiveCid =
    cid != null && Number.isFinite(cid)
      ? cid
      : await resolvePageCid(bvid, page ?? 1)
  const params = new URLSearchParams({
    bvid,
    cid: String(effectiveCid),
  })
  if (qn != null && Number.isFinite(qn)) {
    params.set('qn', String(qn))
  }
  if (preferMp4) {
    params.set('preferMp4', 'true')
  }
  if (forceDash) {
    params.set('forceDash', 'true')
  }
  // 目标分 P 一并下发：CLI 在 cid 缺失或不在分 P 列表时可按 page 定位
  if (page != null && Number.isFinite(page) && page > 0) {
    params.set('page', String(page))
  }

  let res: Response
  try {
    res = await fetch(`${base}/resolve?${params.toString()}`, {
      method: 'GET',
    })
  } catch {
    // fetch 抛出 TypeError：网络不可达、CORS 被拦截、进程未启动等
    throw new CliConnectionError(
      t('CLI 代理连接失败，请确认本地 ZViewer CLI 已启动')
    )
  }

  let data: CliResolveResponse
  try {
    data = (await res.json()) as CliResolveResponse
  } catch {
    throw new CliResolveError(
      t('CLI 代理返回了无效响应（HTTP {{status}}）', { status: res.status })
    )
  }

  if (!res.ok || data.success === false || !data.videoUrl) {
    throw new CliResolveError(
      data.message ||
        data.error ||
        t('CLI 解析 B站 视频失败（HTTP {{status}}）', { status: res.status })
    )
  }

  const resolved: ResolvedSource = {
    title: data.title,
    videoUrl: data.videoUrl,
    audioUrl: data.audioUrl,
    videoBackupUrls: data.videoBackupUrls,
    audioBackupUrls: data.audioBackupUrls,
    videoCodec: data.videoCodec,
    audioCodec: data.audioCodec,
    duration: data.duration,
    format: (data.format as ResolvedSource['format']) || 'mp4',
    loggedIn: data.loggedIn,
    cid: data.cid ?? effectiveCid,
    currentQn: data.currentQn,
    acceptQuality: data.acceptQuality,
    vipStatus: data.vipStatus,
    pages: data.pages,
    currentPage: data.currentPage,
    epId: data.epId,
    seasonId: data.seasonId,
    seasonTitle: data.seasonTitle,
    preview: data.preview,
  }

  // 本地再包一层，确保旧版 CLI 也走代理
  return wrapResolvedSourceWithCliProxy(proxyUrl, resolved)
}

/** 通过 CLI 解析 PGC（ep/ss），用 epId 替代 bvid；CLI 侧用用户 Cookie 调 playurl */
export async function resolveBangumiViaCli(
  proxyUrl: string,
  epId: number,
  cid?: number,
  qn?: number,
  preferMp4?: boolean,
  forceDash?: boolean
): Promise<ResolvedSource> {
  const base = proxyUrl.replace(/\/$/, '')
  const params = new URLSearchParams({
    epId: String(epId),
  })
  if (cid != null && Number.isFinite(cid)) {
    params.set('cid', String(cid))
  }
  if (qn != null && Number.isFinite(qn)) {
    params.set('qn', String(qn))
  }
  if (preferMp4) {
    params.set('preferMp4', 'true')
  }
  if (forceDash) {
    params.set('forceDash', 'true')
  }

  let res: Response
  try {
    res = await fetch(`${base}/resolve?${params.toString()}`, {
      method: 'GET',
    })
  } catch {
    throw new CliConnectionError(
      t('CLI 代理连接失败，请确认本地 ZViewer CLI 已启动')
    )
  }

  let data: CliResolveResponse
  try {
    data = (await res.json()) as CliResolveResponse
  } catch {
    throw new CliResolveError(
      t('CLI 代理返回了无效响应（HTTP {{status}}）', { status: res.status })
    )
  }

  if (!res.ok || data.success === false || !data.videoUrl) {
    throw new CliResolveError(
      data.message ||
        data.error ||
        t('CLI 解析 B站 番剧失败（HTTP {{status}}）', { status: res.status })
    )
  }

  const resolved: ResolvedSource = {
    title: data.title,
    videoUrl: data.videoUrl,
    audioUrl: data.audioUrl,
    videoBackupUrls: data.videoBackupUrls,
    audioBackupUrls: data.audioBackupUrls,
    videoCodec: data.videoCodec,
    audioCodec: data.audioCodec,
    duration: data.duration,
    format: (data.format as ResolvedSource['format']) || 'mp4',
    loggedIn: data.loggedIn,
    cid: data.cid ?? cid,
    currentQn: data.currentQn,
    acceptQuality: data.acceptQuality,
    vipStatus: data.vipStatus,
    pages: data.pages,
    currentPage: data.currentPage,
    epId: data.epId ?? epId,
    seasonId: data.seasonId,
    seasonTitle: data.seasonTitle,
    preview: data.preview,
  }

  return wrapResolvedSourceWithCliProxy(proxyUrl, resolved)
}
