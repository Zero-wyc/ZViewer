/**
 * B站音频地址缓存（`<bvid>:<cid>` → { 播放地址, 解析时间 }），不入后端队列
 * 硬 TTL 2h；能读 deadline 时以真实签名时间为准
 * 距 deadline 不足 15 分钟（无 deadline 按 40 分钟）时后台续签，新地址存入 standby
 */
/** 从代理地址展开内层 URL 读签名 deadline（毫秒），最多展开 4 层 */
function readBiliDeadlineMs(url: string): number | null {
  try {
    for (let depth = 0; url && depth < 4; depth++) {
      const parsed = new URL(url, 'http://zviewer.invalid')
      const raw = parsed.searchParams.get('deadline')
      if (raw && /^\d+$/.test(raw)) {
        const ms = Number(raw) * 1000
        if (Number.isSafeInteger(ms) && ms > 0) return ms
      }
      url = parsed.searchParams.get('url') ?? ''
    }
  } catch {
    // 无法解析则无时效信息
  }
  return null
}

const BILI_AUDIO_URL_TTL_MS = 2 * 60 * 60 * 1000
/** 软过期：仍可播放但应后台续签，避免播到一半签名到期 */
const BILI_AUDIO_SOFT_TTL_MS = 40 * 60 * 1000
/** 提前续签窗口：距真实 deadline 不足此时长就预存新地址 */
const BILI_AUDIO_RENEW_WINDOW_MS = 15 * 60 * 1000

interface BiliStreamEntry {
  /** 播放地址（后端代理 URL，内含 B站 CDN 签名） */
  url: string
  /** 顺带解析的视频地址（歌词页背景复用） */
  videoUrl?: string
  /** 解析时的清晰度，复用须一致以免降级 */
  qn?: number
  durationMs?: number
  at: number
}

const biliStreamMap = new Map<string, BiliStreamEntry>()

/** 备用直链：自愈时提升为当前地址，不直接覆盖缓存（播放中的元素仍指向旧地址） */
const biliStandbyMap = new Map<string, { url: string; at: number }>()

/** 解析代际：只有最后一次发起的结果可写缓存 */
const biliResolveGen = new Map<string, number>()

/** 最近一次后台续签时间 */
const biliRefreshAt = new Map<string, number>()

/** 读取缓存地址，过期或不存在返回 null */
export function getCachedBiliAudioUrl(mapKey: string): string | null {
  return getBiliStreamEntry(mapKey)?.url ?? null
}

/** 读取完整缓存条目（含视频地址与清晰度） */
export function getBiliStreamEntry(mapKey: string): BiliStreamEntry | null {
  const cached = biliStreamMap.get(mapKey)
  if (!cached) return null
  const deadline = readBiliDeadlineMs(cached.url)
  const expired =
    Date.now() - cached.at > BILI_AUDIO_URL_TTL_MS ||
    (deadline != null && Date.now() >= deadline - 60_000)
  if (expired) {
    biliStreamMap.delete(mapKey)
    biliRefreshAt.delete(mapKey)
    return null
  }
  return cached
}

/** 是否该续签：地址仍可用但已进入续签窗口 */
export function isBiliAudioStale(mapKey: string): boolean {
  const cached = biliStreamMap.get(mapKey)
  if (!cached) return false
  // 有 deadline 时按真实签名判断
  const deadline = readBiliDeadlineMs(cached.url)
  if (deadline != null) {
    return Date.now() >= deadline - BILI_AUDIO_RENEW_WINDOW_MS
  }
  // 续签过则从续签时间重新计时
  const last = biliRefreshAt.get(mapKey) ?? cached.at
  return Date.now() - last > BILI_AUDIO_SOFT_TTL_MS
}

/** 记录一次后台续签（续签不写缓存，因此需要单独记时间） */
export function noteBiliRefreshed(mapKey: string): void {
  biliRefreshAt.set(mapKey, Date.now())
}

/** 写入缓存（解析成功后调用） */
export function setCachedBiliAudioUrl(mapKey: string, url: string): void {
  const prev = biliStreamMap.get(mapKey)
  biliStreamMap.set(mapKey, {
    url,
    videoUrl: prev?.videoUrl,
    qn: prev?.qn,
    durationMs: prev?.durationMs,
    at: Date.now(),
  })
}

/** 写入完整解析结果（同时供音频播放与歌词页视频背景复用） */
export function setCachedBiliStream(
  mapKey: string,
  entry: {
    url: string
    videoUrl?: string
    qn?: number
    durationMs?: number
  }
): void {
  biliStreamMap.set(mapKey, { ...entry, at: Date.now() })
  // 新签名从此刻重新计时
  biliRefreshAt.delete(mapKey)
}

/** 作废缓存，连同同一批签名的备用地址一起丢弃 */
export function invalidateBiliAudioUrl(mapKey: string): void {
  biliStreamMap.delete(mapKey)
  biliStandbyMap.delete(mapKey)
  biliRefreshAt.delete(mapKey)
}

/** 标记一次解析开始，返回本次解析的代际号 */
export function beginBiliResolve(mapKey: string): number {
  const next = (biliResolveGen.get(mapKey) ?? 0) + 1
  biliResolveGen.set(mapKey, next)
  return next
}

/** 仅最新一次解析可写入，避免旧结果覆盖新签名 */
export function commitBiliResolve(
  mapKey: string,
  gen: number,
  entry: { url: string; videoUrl?: string; qn?: number; durationMs?: number }
): boolean {
  if (biliResolveGen.get(mapKey) !== gen) return false
  setCachedBiliStream(mapKey, entry)
  return true
}

/** 记录备用直链（后台续签成功后调用） */
export function setBiliStandbyUrl(mapKey: string, url: string): void {
  biliStandbyMap.set(mapKey, { url, at: Date.now() })
}

/** 取出备用直链（取出即消费；未过软 TTL 才可用） */
export function takeBiliStandbyUrl(mapKey: string): string | null {
  const entry = biliStandbyMap.get(mapKey)
  biliStandbyMap.delete(mapKey)
  if (!entry) return null
  if (Date.now() - entry.at > BILI_AUDIO_SOFT_TTL_MS) return null
  return entry.url
}

/** 视频背景源缓存：10 分钟内进出歌词页不重复解析 */
const VIDEO_SOURCE_TTL_MS = 10 * 60 * 1000
const biliVideoSourceMap = new Map<
  string,
  { at: number; source: Record<string, unknown> }
>()

export function getCachedBiliVideoSource<T>(key: string): T | null {
  const cached = biliVideoSourceMap.get(key)
  if (!cached) return null
  if (Date.now() - cached.at > VIDEO_SOURCE_TTL_MS) {
    biliVideoSourceMap.delete(key)
    return null
  }
  return cached.source as T
}

export function setCachedBiliVideoSource(
  key: string,
  source: Record<string, unknown>
): void {
  biliVideoSourceMap.set(key, { at: Date.now(), source })
}

/** 视频源缓存 key：`<bvid>:<cid>:<qn>`，音频解析与歌词页背景共用以便复用 videoUrl */
export function biliVideoSourceKey(
  bvid: string,
  cid: number,
  qn: number
): string {
  return `${bvid}:${cid}:${qn}`
}

/** 正在懒解析中的 B站 条目（key → 解析 Promise；同 key 并发请求挂起等待） */
export const biliResolvingPromises = new Map<string, Promise<void>>()

/** B站 解析默认清晰度（无 CLI 时取 720P MP4 直链，audio 元素仅出声） */
export const BILI_DEFAULT_QN = 64
