/**
 * Twitch 直播解析 API。
 *
 * 后端走两步：GQL 取 PlaybackAccessToken → 拼 usher 主清单。
 * 返回的 videoUrl 是 usher 地址，它的 CORS 只回显 https://www.twitch.tv，
 * 浏览器跨域必败——播放时必须经服务器代理（默认）或本地 CLI（影片级线路），
 * 见 modules/player/services/url-proxy.ts。
 */
import { apiFetch } from '@/lib/api'
import { t } from '@/i18n'
import type { TwitchChannelSummary, TwitchLiveSource, TwitchVOD } from './types'

/** 解析超时：两次上游请求，正常 2~4s */
const RESOLVE_TIMEOUT_MS = 20000

/**
 * 解析 Twitch 直播间取流地址。
 *
 * 未开播不是异常：后端返回 liveStatus=0、videoUrl 为空，由调用方提示。
 * 频道不存在 / 地区受限 / 令牌失败会返回非 2xx，这里抛错。
 */
export async function resolveTwitchLive(
  url: string,
  options?: { movieId?: number }
): Promise<TwitchLiveSource> {
  let fetchUrl = `/api/stream/resolve-twitch-live?url=${encodeURIComponent(url)}`
  if (options?.movieId != null && Number.isFinite(options.movieId)) {
    fetchUrl += `&movieId=${options.movieId}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS)
  try {
    const res = await apiFetch(fetchUrl, { signal: controller.signal })
    const data = (await res.json()) as TwitchLiveSource & {
      success?: boolean
      message?: string
    }
    if (!res.ok) {
      throw new Error(data.message || t('解析 Twitch 直播间失败'))
    }
    return {
      login: data.login,
      displayName: data.displayName || data.login,
      title: data.title || '',
      uname: data.uname || data.displayName || data.login,
      avatar: data.avatar,
      cover: data.cover,
      game: data.game,
      liveStatus: data.liveStatus ?? 0,
      liveTime: data.liveTime,
      online: data.online,
      format: 'hls',
      videoUrl: data.videoUrl || '',
      qualities: data.qualities ?? [],
      expiresAt: data.expiresAt,
      resolvedUrl: data.resolvedUrl,
      isVod: data.isVod === true,
      vodId: data.vodId,
      duration: data.duration,
      createdAt: data.createdAt,
      views: data.views,
      message: data.message,
      code: data.code,
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(t('解析 Twitch 直播间超时，请稍后重试'), { cause: err })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** 搜索超时：单次 GQL 查询 */
const SEARCH_TIMEOUT_MS = 15000

/** 带超时的 JSON 请求，错误信息优先用后端返回的 message */
async function fetchTwitchJSON<T>(url: string, fallback: string): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)
  try {
    const res = await apiFetch(url, { signal: controller.signal })
    const data = (await res.json()) as T & { message?: string }
    if (!res.ok) {
      throw new Error(data.message || fallback)
    }
    return data
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(t('请求 Twitch 超时，请稍后重试'), { cause: err })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 搜索频道/主播，包含未开播的频道。
 *
 * 未开播的频道也返回，因为离线主播的往期直播同样可播（见 listTwitchVODs）。
 */
export async function searchTwitchChannels(
  keyword: string,
  limit = 20
): Promise<TwitchChannelSummary[]> {
  const data = await fetchTwitchJSON<{ channels?: TwitchChannelSummary[] }>(
    `/api/stream/twitch/search?query=${encodeURIComponent(
      keyword
    )}&limit=${limit}`,
    t('搜索 Twitch 频道失败')
  )
  return data.channels ?? []
}

/** 列出某频道的往期直播（按开播时间倒序） */
export async function listTwitchVODs(
  login: string,
  limit = 20
): Promise<TwitchVOD[]> {
  const data = await fetchTwitchJSON<{ vods?: TwitchVOD[] }>(
    `/api/stream/twitch/vods?login=${encodeURIComponent(login)}&limit=${limit}`,
    t('获取 Twitch 往期直播失败')
  )
  return data.vods ?? []
}
