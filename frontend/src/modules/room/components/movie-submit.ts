/**
 * 各来源的添加影片提交器：校验失败提示后返回，成功则 resetForm + 成功提示
 * 只负责 resolve + addMovie + 解析偏好落库，UI 状态由面板管理
 */
import { message } from '@/components/ui/message'
import { useRoomStore } from '@/store/roomStore'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import { detectMediaFormat, type MediaFormat } from '@/lib/mediaFormat'
import { setBilibiliParseOptions } from '@/modules/bilibili/parseOptions'
import { isBilibiliPgcMovie } from '@/modules/movie-source/resolver'
import {
  resolveFTP,
  type FTPParams,
  type ResolvedSource,
} from '@/modules/movie-source/resolveSource'
import {
  resolveOpenList,
  fetchOpenListDirectUrl,
} from '@/modules/openlist/openlistApi'
import { resolveWebDAV, fetchWebDAVDirectUrl } from '@/modules/webdav/webdavApi'
import { resolveFTP as resolveFTPNew } from '@/modules/ftp/ftpApi'
import { resolveEmby } from '@/modules/emby/embyApi'
import { resolveJellyfin } from '@/modules/jellyfin/jellyfinApi'
import {
  resolveServerFile,
  buildServerFileProxyUrl,
} from '@/modules/server-files/serverFilesApi'
import type { UnionMount } from '@/modules/mounts'
import {
  extractTwitchLogin,
  extractTwitchVodId,
  twitchLiveUrl,
  twitchVodUrl,
} from '@/modules/twitch/live'
import { resolveTwitchLive } from '@/modules/twitch/api'
import type { SourceType } from './source-forms'
import { t } from '@/i18n'

type RoomState = ReturnType<typeof useRoomStore.getState>

/** addMovie 载荷；playsvideoEnabled 由面板注入 */
export type SubmitMoviePayload = Omit<
  Parameters<RoomState['addMovie']>[1],
  'playsvideoEnabled'
>

export type SubmitAddMovie = (
  roomId: string,
  payload: SubmitMoviePayload
) => Promise<Awaited<ReturnType<RoomState['addMovie']>>>

/** 提交器共享上下文，面板一次传入全部表单状态 */
export interface SubmitMovieContext {
  roomId: string
  addMovie: SubmitAddMovie
  resetForm: () => void
  setResolveProgress: (text: string) => void
  /** 当前来源类型（区分 webdav/openlist 双形态提交） */
  sourceType: SourceType
  url: string
  /** 最近一次 B站 解析结果（仅 bilibili 分支保证非空） */
  resolvedMovie: ResolvedSource | null
  /** 最近一次 B站 解析是否走 CLI 代理（持久化解析偏好用） */
  resolvedViaCli: boolean
  webdav: { serverUrl: string; path: string }
  openlist: { serverUrl: string; path: string }
  ftp: FTPParams
  serverFilePath: string
  selectedMountId: string
  mounts: UnionMount[]
  webdavDirectLink: boolean
  openlistDirectLink: boolean
  embyDirectLink: boolean
  jellyfinDirectLink: boolean
  isWebdavInternal: boolean
  isOpenlistInternal: boolean
}

export function extractTitleFromUrl(url: string) {
  try {
    const pathname = new URL(url).pathname
    const filename = pathname.split('/').pop() || url
    return decodeURIComponent(filename)
  } catch {
    return url
  }
}

export async function addBilibiliMovie(
  ctx: SubmitMovieContext & { resolvedMovie: ResolvedSource }
) {
  const { resolvedMovie } = ctx
  const title = resolvedMovie.title || ctx.url.trim()
  // 存展开后的完整地址，下游 BV 号/分P/弹幕不依赖短链可达性
  const movieUrl = resolvedMovie.resolvedUrl || ctx.url.trim()
  const isLive = resolvedMovie.isLive === true
  const added = await ctx.addMovie(ctx.roomId, {
    url: movieUrl,
    title,
    source: 'bilibili',
    // 直播间用主播封面，点播由后端解析封面
    cover: isLive ? resolvedMovie.cover : undefined,
    audioUrl: resolvedMovie.audioUrl,
    format: resolvedMovie.format,
    videoCodec: resolvedMovie.videoCodec,
    audioCodec: resolvedMovie.audioCodec,
    // 直播无总时长：留空，播放端按 isLive 处理
    duration: isLive ? 0 : resolvedMovie.duration,
    cid: resolvedMovie.cid,
    currentQn: resolvedMovie.currentQn,
    acceptQuality: resolvedMovie.acceptQuality,
    pages: resolvedMovie.pages,
    currentPage: resolvedMovie.currentPage ?? 1,
    // 直播默认走中转：CDN 有防盗链，房主无法保证观众本机有 CLI；影片设置可改 CLI 线路
    ...(isLive ? { serverProxy: true } : {}),
  })
  // 按实际解析路径持久化偏好，避免预览与正式播放引擎翻转；直播无可持久化的解析偏好
  if (added && !isLive) {
    const sysSettings = useSystemSettingsStore.getState()
    const pgc = isBilibiliPgcMovie(added)
    // PGC 默认「仅 CLI」时物化 cliOnly：全员须连接 CLI 观看
    const pgcCliOnly = pgc && sysSettings.bilibiliPgcDefaultMode === 'cliOnly'
    if (pgcCliOnly && added.cliOnly !== true) {
      void useRoomStore
        .getState()
        .updateMovie(ctx.roomId, added.id, { cliOnly: true })
    }
    if (pgcCliOnly || ctx.resolvedViaCli) {
      setBilibiliParseOptions(added.id, {
        cliEnabled: true,
        preferMp4: false,
      })
    } else {
      const defaultMode = pgc
        ? sysSettings.bilibiliPgcDefaultMode
        : sysSettings.bilibiliDefaultParseMode
      setBilibiliParseOptions(added.id, {
        preferMp4: defaultMode !== 'dash',
      })
    }
  }
  ctx.resetForm()
  message.success(t('影片已添加'))
}

export async function addMp4Movie(ctx: SubmitMovieContext) {
  if (!ctx.url.trim()) {
    message.warning(t('请输入视频地址'))
    return
  }
  const movieUrl = ctx.url.trim()
  const title = extractTitleFromUrl(movieUrl)
  // 自动检测媒体格式，播放时据此选择 HLS/Direct 引擎
  const detectedFormat = detectMediaFormat(movieUrl)
  await ctx.addMovie(ctx.roomId, {
    url: movieUrl,
    title,
    source: 'mp4',
    format: detectedFormat !== 'unknown' ? detectedFormat : undefined,
    // 直链影片强制直连，失败不回退代理
    directLink: true,
  })
  ctx.resetForm()
  message.success(t('影片已添加'))
}

/**
 * Twitch 直播：一步解析入库。
 *
 * 未开播也允许添加——Twitch 主播的开播时间不固定，先收藏频道、开播后点开
 * 即可看，比「必须先开播才能添加」顺手。
 *
 * 线路默认服务器中转：usher 主清单的 CORS 只回显 https://www.twitch.tv，
 * 浏览器跨域必败；房主可在影片卡片切到 CLI 线路（各端本地代理）。
 */
export async function addTwitchMovie(ctx: SubmitMovieContext) {
  const input = ctx.url.trim()
  if (!input) {
    message.warning(t('请输入 Twitch 频道链接或频道名'))
    return
  }

  // 往期直播：独立链路（录播令牌 + usher /vod/<id>.m3u8），时长来自上游
  const vodId = extractTwitchVodId(input)
  if (vodId) {
    ctx.setResolveProgress(t('正在解析 Twitch 往期直播...'))
    const vod = await resolveTwitchLive(input)
    if (!vod.videoUrl) {
      throw new Error(vod.message || t('往期直播解析失败'))
    }
    await ctx.addMovie(ctx.roomId, {
      url: vod.resolvedUrl || twitchVodUrl(vodId),
      title: vod.title || `Twitch ${vodId}`,
      source: 'twitch',
      cover: vod.cover || vod.avatar,
      format: 'hls',
      // 录播有点播总时长，播放端据此显示进度条
      duration: vod.duration ?? 0,
      serverProxy: true,
    })
    ctx.resetForm()
    message.success(t('影片已添加'))
    return
  }

  const login = extractTwitchLogin(input)
  if (!login) {
    message.warning(t('无法识别 Twitch 频道，请检查链接'))
    return
  }

  ctx.setResolveProgress(t('正在解析 Twitch 直播间...'))
  const live = await resolveTwitchLive(input)
  await ctx.addMovie(ctx.roomId, {
    url: live.resolvedUrl || twitchLiveUrl(live.login || login),
    title: live.title || live.displayName || login,
    source: 'twitch',
    cover: live.cover || live.avatar,
    format: 'hls',
    // 直播没有总时长，播放端按 isLive 走直播模式
    duration: 0,
    serverProxy: true,
  })
  ctx.resetForm()
  message.success(t('影片已添加'))
}

export async function addPathMountMovie(ctx: SubmitMovieContext) {
  // WebDAV/OpenList 共用协议逻辑；内网地址强制服务器转发
  const isDirect =
    ctx.sourceType === 'webdav'
      ? ctx.isWebdavInternal
        ? false
        : ctx.webdavDirectLink
      : ctx.isOpenlistInternal
        ? false
        : ctx.openlistDirectLink
  const mountPath = (
    ctx.sourceType === 'webdav' ? ctx.webdav.path : ctx.openlist.path
  ).trim()
  const mountServerUrl =
    (ctx.sourceType === 'webdav'
      ? ctx.webdav.serverUrl
      : ctx.openlist.serverUrl
    ).trim() || undefined
  const label = ctx.sourceType === 'webdav' ? 'WebDAV' : 'OpenList'
  const resolveMount =
    ctx.sourceType === 'webdav' ? resolveWebDAV : resolveOpenList
  const fetchDirect =
    ctx.sourceType === 'webdav' ? fetchWebDAVDirectUrl : fetchOpenListDirectUrl

  if (!mountPath) {
    message.warning(t('请填写文件路径'))
    return
  }
  const mountId = Number(ctx.selectedMountId)
  if (!mountId) {
    message.warning(t('请选择已保存的 {{label}} 挂载', { label }))
    return
  }
  let title: string
  let movieUrl: string
  let format: MediaFormat
  let duration: number | undefined

  if (isDirect) {
    // 直链模式：后端用挂载凭证获取直链 URL 与按文件名检测的格式
    ctx.setResolveProgress(t('正在获取 {{label}} 直链...', { label }))
    const direct = await fetchDirect(mountId, mountPath)
    movieUrl = direct.directUrl
    format = direct.format
    title = extractTitleFromUrl(mountPath)
  } else {
    // 代理模式：resolve 返回相对 proxy URL，后端按 movieId 重写
    ctx.setResolveProgress(t('正在解析 {{label}} 文件...', { label }))
    const resolved = await resolveMount(mountId, mountPath)
    title = resolved.title || extractTitleFromUrl(mountPath)
    movieUrl = resolved.videoUrl
    format = resolved.format
    duration = resolved.duration
  }
  await ctx.addMovie(ctx.roomId, {
    url: movieUrl,
    title,
    source: ctx.sourceType,
    format,
    duration,
    serverUrl: mountServerUrl,
    sourceMountId: mountId,
    path: mountPath,
    directLink: isDirect,
  })
  ctx.resetForm()
  message.success(t('影片已添加'))
}

export async function addFtpMovie(ctx: SubmitMovieContext) {
  if (!ctx.ftp.serverUrl.trim() || !ctx.ftp.path.trim()) {
    message.warning(t('请填写服务器地址与路径'))
    return
  }
  ctx.setResolveProgress(t('正在解析 FTP 文件...'))
  // 优先用已保存挂载的 API，手动填写回退旧 API
  const mountId = Number(ctx.selectedMountId)
  let title: string
  let movieUrl: string
  let format: MediaFormat

  if (mountId) {
    const resolved = await resolveFTPNew(mountId, ctx.ftp.path.trim())
    title = resolved.title || extractTitleFromUrl(ctx.ftp.path.trim())
    movieUrl = resolved.videoUrl
    format = resolved.format
  } else {
    const resolved = await resolveFTP({
      serverUrl: ctx.ftp.serverUrl.trim(),
      path: ctx.ftp.path.trim(),
      port: ctx.ftp.port,
      username: ctx.ftp.username || undefined,
      password: ctx.ftp.password || undefined,
    })
    title = resolved.title || extractTitleFromUrl(ctx.ftp.path.trim())
    movieUrl = resolved.videoUrl
    format = resolved.format
  }
  await ctx.addMovie(ctx.roomId, {
    url: movieUrl,
    title,
    source: 'ftp',
    format,
    serverUrl: ctx.ftp.serverUrl.trim(),
    sourceMountId: mountId || undefined,
    path: ctx.ftp.path.trim(),
    username: ctx.ftp.username || undefined,
    password: ctx.ftp.password || undefined,
  })
  ctx.resetForm()
  message.success(t('影片已添加'))
}

// Emby 与 Jellyfin 同构，仅标签与 API 不同
export async function addMediaServerMovie(
  ctx: SubmitMovieContext,
  label: 'Emby' | 'Jellyfin'
) {
  const resolveMount = label === 'Emby' ? resolveEmby : resolveJellyfin
  const directLink =
    label === 'Emby' ? ctx.embyDirectLink : ctx.jellyfinDirectLink
  const source = label === 'Emby' ? 'emby' : 'jellyfin'
  const mountId = Number(ctx.selectedMountId)
  if (!mountId) {
    message.warning(t('请选择已保存的 {{label}} 挂载', { label }))
    return
  }
  // 媒体库型来源需浏览选条目，也支持直接粘贴 itemId
  const itemId = ctx.url.trim()
  if (!itemId) {
    message.warning(
      t('请通过「浏览 {{label}} 媒体库」选择条目，或粘贴 itemId', { label })
    )
    return
  }
  ctx.setResolveProgress(t('正在解析 {{label}} 条目...', { label }))
  const resolved = await resolveMount(mountId, itemId)
  const mount = ctx.mounts.find((m) => m.id === mountId)
  await ctx.addMovie(ctx.roomId, {
    // 直链 URL 内嵌上游令牌，不落库不广播：统一存稳定代理地址，播放时由
    // /api/<prefix>/movie-source 按 directLink 实时解析真实直链
    url: resolved.videoUrl,
    title: resolved.title || extractTitleFromUrl(itemId),
    source,
    format: resolved.format,
    duration: resolved.duration,
    serverUrl: mount?.serverUrl,
    sourceMountId: mountId,
    path: itemId,
    directLink,
  })
  ctx.resetForm()
  message.success(t('影片已添加'))
}

export async function addServerFilesMovie(ctx: SubmitMovieContext) {
  if (!ctx.serverFilePath.trim()) {
    message.warning(t('请选择服务器文件'))
    return
  }
  ctx.setResolveProgress(t('正在解析服务器文件...'))
  const resolved = await resolveServerFile(ctx.serverFilePath.trim())
  const movieUrl = buildServerFileProxyUrl(ctx.serverFilePath.trim())
  // 音轨编码仅作元数据存储；playsvideo 由播放时按容器与音轨判定
  await ctx.addMovie(ctx.roomId, {
    url: movieUrl,
    title: resolved.title,
    source: 'server-files',
    format: resolved.format as MediaFormat,
    path: ctx.serverFilePath.trim(),
    duration: resolved.duration ?? undefined,
    audioCodec: resolved.audioCodec ?? undefined,
  })
  ctx.resetForm()
  message.success(t('影片已添加'))
}
