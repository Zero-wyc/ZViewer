import { apiFetch } from '@/lib/api'
import type {
  BilibiliQrData,
  BilibiliUserInfo,
  ResolveProgressLine,
  ResolvedLiveSource,
  ResolvedSource,
} from './types'
import { t } from '@/i18n'

/** VIP 专属 qn 列表，仅供 UI 标记；权限过滤以服务端为准 */
export { VIP_ONLY_QNS } from './quality'

/** 一起听「哔哩哔哩」页的视频条目（分区/收藏通用） */
export interface BilibiliVideoItem {
  bvid: string
  title: string
  pic: string
  /** 时长（秒） */
  duration: number
  upName: string
  /** 第一 P 的 cid（收藏列表无 cid，点击时经 view 接口补取） */
  cid?: number
  /** 播放量 */
  view?: number
  /** 弹幕数 */
  danmaku?: number
  /** 发布时间（分区）/ 收藏时间（收藏夹），秒级时间戳 */
  date?: number
  /** 空格分隔的视频标签（搜索接口返回；屏蔽词过滤用） */
  tag?: string
}

/** 音乐分区最新视频（后端 dynamic/region，rid=3） */
export async function getBilibiliRegionNew(
  rid = 3,
  ps = 20,
  pn = 1
): Promise<{ items: BilibiliVideoItem[]; total: number | null }> {
  const res = await apiFetch(
    `/api/stream/bilibili/region-new?rid=${rid}&ps=${ps}&pn=${pn}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    items?: BilibiliVideoItem[]
    total?: number
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取分区视频失败'))
  }
  return { items: data.items ?? [], total: data.total ?? null }
}

/** 收藏视频列表；未登录 B站 时后端返回 401 */
export async function getBilibiliFavVideos(
  ps = 20,
  mediaId?: number,
  pn = 1
): Promise<{
  folderTitle: string
  items: BilibiliVideoItem[]
  total: number | null
}> {
  const res = await apiFetch(
    `/api/stream/bilibili/fav-videos?ps=${ps}&pn=${pn}${
      mediaId ? `&mediaId=${mediaId}` : ''
    }`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    folderTitle?: string
    items?: BilibiliVideoItem[]
    total?: number
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取收藏视频失败'))
  }
  return {
    folderTitle: data.folderTitle ?? '',
    items: data.items ?? [],
    total: data.total ?? null,
  }
}

/** 收藏夹条目（created/list-all；该接口无封面，cover 一般为空） */
export interface BilibiliFavFolder {
  id: number
  title: string
  mediaCount: number
  cover: string
}

/** 收藏夹列表（我的收藏右列切换用）；未登录时后端返回 401 */
export async function getBilibiliFavFolders(): Promise<BilibiliFavFolder[]> {
  const res = await apiFetch('/api/stream/bilibili/fav-folders')
  const data = (await res.json()) as {
    success: boolean
    message?: string
    folders?: BilibiliFavFolder[]
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取收藏夹列表失败'))
  }
  return data.folders ?? []
}

/** 收藏夹缓存 TTL（毫秒）与 in-flight 去重：hover 预取，弹窗打开零等待 */
const FAV_FOLDER_TTL_MS = 60 * 1000
let favFolderCache: {
  list: BilibiliFavFolder[]
  fetchedAt: number
} | null = null
let favFolderInflight: Promise<BilibiliFavFolder[]> | null = null

/** 预取/获取 B站 收藏夹列表（缓存命中直接返回；并发共享同一 in-flight） */
export function prefetchBiliFavFolders(): Promise<BilibiliFavFolder[]> {
  if (
    favFolderCache &&
    Date.now() - favFolderCache.fetchedAt < FAV_FOLDER_TTL_MS
  ) {
    return Promise.resolve(favFolderCache.list)
  }
  if (favFolderInflight) return favFolderInflight
  favFolderInflight = (async () => {
    const list = await getBilibiliFavFolders()
    favFolderCache = { list, fetchedAt: Date.now() }
    return list
  })()
  // in-flight 槽位清理（挂在吞错分支上，不干扰调用方持有的原 Promise）
  void favFolderInflight
    .catch(() => {})
    .finally(() => {
      favFolderInflight = null
    })
  return favFolderInflight
}

/** B站 视频搜索：后端 searchVideos，条目无 cid（点击时经 view 补取） */
/** 音乐种类数据源模式：关键词搜索 / B站标签检索 / 两者混合 */
export type BiliRegionSource = 'search' | 'tag' | 'mixed'

export async function searchBilibiliVideos(
  keyword: string,
  pn = 1,
  mode: BiliRegionSource = 'search'
): Promise<{ items: BilibiliVideoItem[]; total: number | null }> {
  const res = await apiFetch(
    `/api/stream/bilibili/search?keyword=${encodeURIComponent(
      keyword
    )}&pn=${pn}&mode=${mode}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    items?: BilibiliVideoItem[]
    total?: number
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('搜索失败'))
  }
  return { items: data.items ?? [], total: data.total ?? null }
}

/** 相关推荐视频（自动连播用）：后端 view → archive/related，条目含 cid 可直接插播 */
export async function getBilibiliRelated(
  bvid: string
): Promise<BilibiliVideoItem[]> {
  const res = await apiFetch(
    `/api/stream/bilibili/related?bvid=${encodeURIComponent(bvid)}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    items?: BilibiliVideoItem[]
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取相关推荐失败'))
  }
  return data.items ?? []
}

/** B站 AI 字幕行（from/to 秒） */
export interface BilibiliAiSubtitleLine {
  from: number
  to: number
  content: string
}

/** 视频 AI 字幕（WBI 签名 conclusion/get）；无字幕/未登录返回空数组 */
export async function getBilibiliAiSubtitle(
  bvid: string,
  cid: number
): Promise<BilibiliAiSubtitleLine[]> {
  const res = await apiFetch(
    `/api/stream/bilibili/ai-subtitle?bvid=${encodeURIComponent(bvid)}&cid=${cid}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    lines?: BilibiliAiSubtitleLine[]
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取 AI 字幕失败'))
  }
  return data.lines ?? []
}

/** 把 B站 图片地址补全为 HTTPS（含协议相对地址） */
function normalizeBilibiliImageUrl(url: string): string {
  if (!url) return ''
  if (url.startsWith('//')) return `https:${url}`
  if (!/^https?:\/\//i.test(url)) return `https://${url}`
  return url
}

export async function getBilibiliQrCode(): Promise<BilibiliQrData> {
  const res = await apiFetch('/api/stream/bilibili/qr')
  const data = (await res.json()) as {
    success: boolean
    message?: string
    qrcodeKey?: string
    qrUrl?: string
    qrDataUrl?: string
  }
  if (!res.ok || !data.success || !data.qrcodeKey || !data.qrDataUrl) {
    throw new Error(data.message || t('获取二维码失败'))
  }
  return {
    qrcodeKey: data.qrcodeKey,
    qrUrl: data.qrUrl || '',
    qrDataUrl: data.qrDataUrl,
  }
}

export async function pollBilibiliQrCode(
  qrcodeKey: string
): Promise<{ status: number; message: string; loggedIn: boolean }> {
  const res = await apiFetch(
    `/api/stream/bilibili/qr/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    status?: number
    loggedIn?: boolean
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('轮询二维码状态失败'))
  }
  return {
    status: data.status ?? -1,
    message: data.message || '',
    loggedIn: !!data.loggedIn,
  }
}

export async function getBilibiliLoginStatus(): Promise<boolean> {
  try {
    const res = await apiFetch('/api/stream/bilibili/login-status')
    const data = (await res.json()) as { success: boolean; loggedIn?: boolean }
    return !!data.loggedIn
  } catch {
    return false
  }
}

export async function logoutBilibili(): Promise<void> {
  await apiFetch('/api/stream/bilibili/logout', {
    method: 'POST',
  })
}

/** 当前绑定的 B站 Cookie；未登录返回空串 */
export async function getBilibiliCookie(): Promise<string> {
  try {
    const res = await apiFetch('/api/stream/bilibili/cookie')
    const data = (await res.json()) as { success: boolean; cookie?: string }
    return data.success && data.cookie ? data.cookie : ''
  } catch {
    return ''
  }
}

/** 用粘贴的 Cookie 登录 B站，后端验证后保存凭证 */
export async function loginBilibiliWithCookie(
  cookie: string
): Promise<{ name: string; avatar: string }> {
  const res = await apiFetch('/api/stream/bilibili/cookie-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookie }),
  })
  // 防止非 JSON 响应（如 404 HTML 页面）导致 JSON 解析报错
  const contentType = res.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    throw new Error(
      t('服务器返回了非 JSON 响应 ({{status}})，请确认后端服务已正常运行', {
        status: res.status,
      })
    )
  }
  const data = (await res.json()) as {
    success: boolean
    message?: string
    name?: string
    avatar?: string
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('Cookie 登录失败'))
  }
  return {
    name: data.name || '',
    avatar: data.avatar || '',
  }
}

export async function getBilibiliUserInfo(): Promise<BilibiliUserInfo | null> {
  try {
    const res = await apiFetch('/api/stream/bilibili/user-info')
    const data = (await res.json()) as {
      success: boolean
      name?: string
      face?: string
      avatar?: string
      vipStatus?: 0 | 1
      message?: string
    }
    if (!res.ok || !data.success || !data.name) {
      return null
    }
    return {
      name: data.name,
      avatar: normalizeBilibiliImageUrl(data.face || data.avatar || ''),
      vipStatus: data.vipStatus,
    }
  } catch {
    return null
  }
}

/** 「添加视频」弹窗搜索结果（x/web-interface/view 精简透传） */
export interface BilibiliVideoViewInfo {
  bvid: string
  title: string
  pic: string
  duration: number
  upName: string
  cid: number
  pages: { page: number; part: string; cid: number; duration?: number }[]
}

/** 按 BV 号查视频信息；匿名可查，登录时带 Cookie */
export async function getBilibiliVideoView(
  bvid: string
): Promise<BilibiliVideoViewInfo> {
  const res = await apiFetch(
    `/api/stream/bilibili/view?bvid=${encodeURIComponent(bvid)}`
  )
  const data = (await res.json()) as BilibiliVideoViewInfo & {
    success: boolean
    message?: string
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取视频信息失败'))
  }
  return {
    bvid: data.bvid,
    title: data.title,
    pic: data.pic,
    duration: data.duration,
    upName: data.upName,
    cid: data.cid,
    pages: data.pages ?? [],
  }
}

function mapResolvedBilibili(data: ResolveProgressLine): ResolvedSource {
  return {
    title: data.title,
    videoUrl: data.videoUrl ?? '',
    audioUrl: data.audioUrl,
    videoBackupUrls: data.videoBackupUrls,
    audioBackupUrls: data.audioBackupUrls,
    videoCodec: data.videoCodec,
    audioCodec: data.audioCodec,
    duration: data.duration,
    format: data.format || 'mp4',
    loggedIn: data.loggedIn,
    cid: data.cid,
    currentQn: data.currentQn,
    acceptQuality: data.acceptQuality,
    isHdr: data.isHdr,
    hdrType: data.hdrType,
    videoCodecid: data.videoCodecid,
    vipStatus: data.vipStatus,
    pages: data.pages,
    currentPage: data.currentPage,
    resolvedUrl: data.resolvedUrl,
  }
}

/** 把后端错误码挂到 Error 上，供调用方区分可操作场景（如管理员关闭了 CLI 房主解析）。 */
function withResolveCode(err: Error, code?: string): Error {
  if (code) {
    ;(err as Error & { code?: string }).code = code
  }
  return err
}

async function parseNdjsonStream(
  res: Response,
  onProgress?: (step: string, message: string) => void
): Promise<ResolvedSource> {
  // 先完整读取 NDJSON 文本再逐行解析：流式读取在部分环境会报 net::ERR_ABORTED
  let text: string
  try {
    text = await res.text()
  } catch (err) {
    console.warn('[resolveBilibili] 读取响应体失败:', err)
    throw new Error(t('解析响应失败'), { cause: err })
  }

  let resolved: ResolvedSource | null = null
  let streamError: Error | null = null

  const lines = text.split('\n')
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const data = JSON.parse(line) as ResolveProgressLine
      if (data.status === 'parsing' && data.step && data.message) {
        onProgress?.(data.step, data.message)
      } else if (data.status === 'done' && data.videoUrl) {
        resolved = mapResolvedBilibili(data)
      } else if (data.status === 'error') {
        if (data.code === 'NO_PERMISSION') {
          streamError = new Error(
            data.message || t('无权限播放，可能需要大会员')
          )
        } else {
          streamError = withResolveCode(
            new Error(data.message || t('解析 B站 视频失败')),
            data.code
          )
        }
      }
    } catch (err) {
      console.warn('[resolveBilibili] 解析进度行失败:', line, err)
    }
  }

  if (streamError) {
    throw streamError
  }

  if (resolved) {
    return resolved
  }

  throw new Error(t('解析 B站 视频未完成'))
}

/** 解析总超时（毫秒）：后端含 VIP 校验、playurl、CDN 探测与 MP4 降级，正常 10s 内完成 */
const RESOLVE_TIMEOUT_MS = 30000

export async function resolveBilibili(
  url: string,
  qn?: number,
  onProgress?: (step: string, message: string) => void,
  options?: {
    preferMp4?: boolean
    forceDash?: boolean
    page?: number
    cid?: number
    audioOnly?: boolean
    /** 按房间房主的 Cookie 身份解析（会员专享集拿完整内容）；Cookie 不回传 */
    movieId?: number
    /** CLI 房主直链标记：需与 movieId 同用，后端校验管理员开关 */
    cliHost?: boolean
    /** 跳过服务端 CDN 探测：媒体由观众本机拉取时，机房探测结果不代表用户网络 */
    skipCdnCheck?: boolean
  }
): Promise<ResolvedSource> {
  let fetchUrl = `/api/stream/resolve-bilibili?url=${encodeURIComponent(url)}`
  if (qn != null && Number.isFinite(qn)) {
    fetchUrl += `&qn=${qn}`
  }
  if (options?.preferMp4) {
    fetchUrl += `&preferMp4=true`
  }
  if (options?.forceDash) {
    fetchUrl += `&forceDash=true`
  }
  if (
    options?.cid != null &&
    Number.isSafeInteger(options.cid) &&
    options.cid > 0
  )
    fetchUrl += `&cid=${options.cid}`
  if (
    options?.page != null &&
    Number.isFinite(options.page) &&
    options.page > 0
  ) {
    fetchUrl += `&page=${options.page}`
  }
  if (options?.movieId != null && Number.isFinite(options.movieId)) {
    fetchUrl += `&movieId=${options.movieId}`
  }
  if (options?.cliHost) {
    fetchUrl += `&cliHost=1`
  }
  if (options?.skipCdnCheck) {
    fetchUrl += `&skipCdnCheck=1`
  }

  // 整体超时：流式响应不结束时主动 abort，控制器在 finally 清理
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS)
  try {
    const res = await apiFetch(fetchUrl, { signal: controller.signal })
    const contentType = res.headers.get('content-type') || ''

    if (contentType.includes('application/x-ndjson')) {
      return await parseNdjsonStream(res, onProgress)
    }

    // 兼容旧版纯 JSON 响应
    const data = (await res.json()) as ResolveProgressLine
    if (!res.ok || !data.success || !data.videoUrl) {
      if (data.code === 'NO_PERMISSION') {
        throw new Error(data.message || t('无权限播放，可能需要登录或大会员'))
      }
      throw withResolveCode(
        new Error(data.message || t('解析 B站 视频失败')),
        data.code
      )
    }
    return mapResolvedBilibili(data)
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(t('解析 B站 视频超时，请稍后重试'), { cause: err })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** 用本地持久化的偏好解析 B站 视频；编码格式由后端适配 */
export async function resolveBilibiliWithOptions(
  url: string,
  qn?: number,
  onProgress?: (step: string, message: string) => void,
  extraOptions?: {
    preferMp4?: boolean
    forceDash?: boolean
    page?: number
    cid?: number
    audioOnly?: boolean
    movieId?: number
    /** CLI 房主直链模式（配合 movieId 使用），后端校验管理员开关 */
    cliHost?: boolean
    /** 跳过服务端 CDN 探测（媒体流由观众本机拉取时使用） */
    skipCdnCheck?: boolean
  }
): Promise<ResolvedSource> {
  return resolveBilibili(url, qn, onProgress, {
    preferMp4: extraOptions?.preferMp4,
    forceDash: extraOptions?.forceDash,
    page: extraOptions?.page,
    cid: extraOptions?.cid,
    audioOnly: extraOptions?.audioOnly,
    movieId: extraOptions?.movieId,
    cliHost: extraOptions?.cliHost,
    skipCdnCheck: extraOptions?.skipCdnCheck,
  })
}

/** 自定义栏目数据源类型：合集（season）/ 系列（series）/ 收藏夹（favlist） */
export type BiliCustomKind = 'season' | 'series' | 'favlist'

/** 栏目链接解析结果（后端 /bilibili/link-meta） */
export interface BiliLinkMeta {
  kind: BiliCustomKind
  /** UP 主 mid（收藏夹链接可能无） */
  mid: number | null
  /** 列表 id：合集/系列为 sid，收藏夹为 fid */
  listId: number
  /** B站 侧标题（前端预填栏目名） */
  title: string
  total: number | null
}

/** 解析栏目链接（合集/系列/收藏夹，b23.tv 自动展开）；无法识别或私密时抛错 */
export async function fetchBiliLinkMeta(url: string): Promise<BiliLinkMeta> {
  const res = await apiFetch(
    `/api/stream/bilibili/link-meta?url=${encodeURIComponent(url)}`
  )
  const data = (await res.json()) as BiliLinkMeta & {
    success: boolean
    message?: string
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('解析链接失败'))
  }
  return {
    kind: data.kind,
    mid: data.mid,
    listId: data.listId,
    title: data.title,
    total: data.total,
  }
}

/** 合集 / 系列视频分页（自定义栏目浏览） */
export async function fetchBiliCollectionVideos(
  mid: number,
  sid: number,
  kind: 'season' | 'series',
  pn = 1,
  ps = 20
): Promise<{ items: BilibiliVideoItem[]; total: number | null }> {
  const res = await apiFetch(
    `/api/stream/bilibili/collection-videos?mid=${mid}&sid=${sid}&kind=${kind}&pn=${pn}&ps=${ps}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    items?: BilibiliVideoItem[]
    total?: number | null
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取合集视频失败'))
  }
  return { items: data.items ?? [], total: data.total ?? null }
}

/** 任意公开收藏夹视频分页（media_id = 收藏夹 fid） */
export async function fetchBiliFavListVideos(
  fid: number,
  pn = 1,
  ps = 20
): Promise<{ items: BilibiliVideoItem[]; total: number | null }> {
  const res = await apiFetch(
    `/api/stream/bilibili/fav-list-videos?fid=${fid}&pn=${pn}&ps=${ps}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    items?: BilibiliVideoItem[]
    total?: number | null
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取收藏夹视频失败'))
  }
  return { items: data.items ?? [], total: data.total ?? null }
}


/** B站 评论条目（主楼 / 楼中楼通用归一化结构） */
export interface BiliCommentItem {
  rpid: number
  mid: number
  name: string
  /** 头像 URL（hdslb 直链，展示须走 /api/stream/proxy-image） */
  avatar: string
  content: string
  /** 发布时间（秒级 Unix） */
  time: number
  like: number
  replyCount: number
  /** 表情映射：键为 [名称] 原文，值为表情图 URL */
  emote: Record<string, string>
  /** IP 属地（可能为空） */
  location: string
}

export interface BiliCommentsPage {
  /** 评论总数（含楼中楼口径） */
  total: number
  replies: BiliCommentItem[]
  /** 下一页游标（null = 没有更多；主楼游标分页用） */
  next: number | null
  /** 未登录游客模式：B站 仅开放前 3 条主楼 */
  loginLimited: boolean
}

/** 主楼评论分页（mode: 2=按时间游标分页 / 3=按热度，游标 next 传 0 表示首页） */
export async function fetchBiliComments(
  bvid: string,
  mode: '2' | '3',
  next = 0
): Promise<BiliCommentsPage> {
  const res = await apiFetch(
    `/api/stream/bilibili/comments?bvid=${bvid}&mode=${mode}&next=${next}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    total?: number
    replies?: BiliCommentItem[]
    next?: number | null
    loginLimited?: boolean
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取评论失败'))
  }
  return {
    total: data.total ?? 0,
    replies: data.replies ?? [],
    next: data.next ?? null,
    loginLimited: !!data.loginLimited,
  }
}

/** 楼中楼回复分页（pn 传统分页） */
export async function fetchBiliCommentReplies(
  bvid: string,
  rpid: number,
  pn = 1,
  ps = 10
): Promise<{ total: number; replies: BiliCommentItem[] }> {
  const res = await apiFetch(
    `/api/stream/bilibili/comment-replies?bvid=${bvid}&rpid=${rpid}&pn=${pn}&ps=${ps}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    total?: number
    replies?: BiliCommentItem[]
  }
  if (!res.ok || !data.success) {
    throw new Error(data.message || t('获取回复失败'))
  }
  return { total: data.total ?? 0, replies: data.replies ?? [] }
}

/** B站 直播解析的超时（毫秒）：两次上游请求，正常 1~3s。 */
const LIVE_RESOLVE_TIMEOUT_MS = 15000

/**
 * 解析直播间取流地址：videoUrl 是签名 CDN 地址，需 Referer: live.bilibili.com，播放必须走代理。
 * 未开播不是错误：返回 liveStatus=0、videoUrl 为空
 */
export async function resolveBilibiliLive(
  url: string,
  options?: { qn?: number; movieId?: number }
): Promise<ResolvedLiveSource> {
  let fetchUrl = `/api/stream/resolve-bilibili-live?url=${encodeURIComponent(url)}`
  if (options?.qn != null && Number.isFinite(options.qn) && options.qn > 0) {
    fetchUrl += `&qn=${options.qn}`
  }
  if (options?.movieId != null && Number.isFinite(options.movieId)) {
    fetchUrl += `&movieId=${options.movieId}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LIVE_RESOLVE_TIMEOUT_MS)
  try {
    const res = await apiFetch(fetchUrl, { signal: controller.signal })
    const data = (await res.json()) as ResolvedLiveSource & {
      success: boolean
      message?: string
    }
    if (!res.ok || !data.success) {
      throw new Error(data.message || t('解析直播间失败'))
    }
    return {
      roomId: data.roomId,
      shortId: data.shortId,
      uid: data.uid,
      title: data.title,
      uname: data.uname,
      cover: data.cover,
      keyframe: data.keyframe,
      area: data.area,
      liveStatus: data.liveStatus ?? 0,
      liveTime: data.liveTime,
      online: data.online,
      format: data.format === 'hls' ? 'hls' : 'flv',
      protocol: data.protocol,
      codec: data.codec,
      videoUrl: data.videoUrl ?? '',
      currentQn: data.currentQn,
      qualities: data.qualities,
      expiresAt: data.expiresAt,
      resolvedUrl: data.resolvedUrl,
      message: data.message,
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(t('解析直播间超时，请稍后重试'), { cause: err })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}
