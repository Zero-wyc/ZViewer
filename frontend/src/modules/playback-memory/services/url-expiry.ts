/**
 * B站 URL 过期检测
 *
 * B站 CDN URL 带 deadline 参数（Unix 秒），过期后返回 403。先解析 URL 里的
 * deadline，解析不到再看 video error（MEDIA_ERR_SRC_NOT_SUPPORTED 或 403）。
 * 过期后观众端暂停并提示等待房主重连。
 */

/**
 * 解析 URL 中的 deadline 参数，返回毫秒时间戳
 *
 * 无该参数或非 B站 URL 时返回 null
 */
export function getBilibiliUrlDeadline(url: string): number | null {
  // Both the server proxy and the local CLI wrap CDN URLs in a `url` query.
  try {
    for (let depth = 0; url && depth < 4; depth++) {
      const parsed = new URL(url, 'http://zviewer.invalid')
      const deadline = parsed.searchParams.get('deadline')
      if (deadline && /^\d+$/.test(deadline)) {
        const milliseconds = Number(deadline) * 1000
        if (Number.isSafeInteger(milliseconds) && milliseconds > 0) {
          return milliseconds
        }
      }
      url = parsed.searchParams.get('url') ?? ''
    }
  } catch {
    // Invalid URL.
  }
  return null
}

/** Refresh before expiry; unlike the viewer warning this has no grace delay. */
export function isBilibiliUrlExpiring(url: string): boolean {
  const deadline = getBilibiliUrlDeadline(url)
  return deadline != null && Date.now() >= deadline - 60_000
}

export function isBilibiliUrlExpired(url: string): boolean {
  const deadline = getBilibiliUrlDeadline(url)
  return deadline != null && Date.now() >= deadline + 60_000
}

/**
 * video 错误是否由 URL 过期导致
 *
 * 仅在 error.code 为 MEDIA_ERR_SRC_NOT_SUPPORTED 且 video 处于 NETWORK_NO_SOURCE
 * 时为真，避免切换视频源与瞬时错误误报
 *
 * @param error MediaError
 * @param video video 元素
 * @returns true 表示可能是 URL 过期
 */
export function isVideoErrorFromExpiry(
  error: HTMLMediaElement['error'],
  video?: HTMLVideoElement | null
): boolean {
  if (!error) return false
  if (error.code !== MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) return false
  if (video && video.networkState !== HTMLMediaElement.NETWORK_NO_SOURCE) {
    return false
  }
  return true
}

/**
 * 综合判断视频源是否过期：优先 URL deadline，其次 video error
 *
 * @param url 视频 URL
 * @param videoError video 元素的 error
 * @param video video 元素
 * @returns true 表示已过期
 */
export function isVideoSourceExpired(
  url: string,
  videoError?: HTMLMediaElement['error'] | null,
  video?: HTMLVideoElement | null
): boolean {
  if (isBilibiliUrlExpired(url)) return true

  // 无可用 deadline 时看 video error，且源站须为 bilivideo.com
  if (videoError && isVideoErrorFromExpiry(videoError, video)) {
    try {
      const urlObj = new URL(url)
      return urlObj.hostname.includes('bilivideo.com')
    } catch {
      return false
    }
  }

  return false
}
