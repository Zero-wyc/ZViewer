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
import type { TwitchLiveSource } from './types'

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
