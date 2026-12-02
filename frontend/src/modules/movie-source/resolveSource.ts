import type { ResolvedSource } from '@/modules/bilibili/types'
import type { MediaFormat } from '@/lib/mediaFormat'
import { apiFetch, getApiUrl, safeJson } from '@/lib/api'
import { t } from '@/i18n'

export type {
  QualityOption,
  ResolvedSource,
  BilibiliQrData,
  BilibiliUserInfo,
  ResolveProgressLine,
  BilibiliParseOptions,
} from '@/modules/bilibili/types'
export {
  getBilibiliParseOptions,
  setBilibiliParseOptions,
} from '@/modules/bilibili/parseOptions'
export {
  resolveBilibili,
  resolveBilibiliWithOptions,
  getBilibiliUserInfo,
  getBilibiliQrCode,
  pollBilibiliQrCode,
  getBilibiliLoginStatus,
  loginBilibiliWithCookie,
  logoutBilibili,
  getBilibiliCookie,
} from '@/modules/bilibili/bilibiliApi'

export interface FTPParams {
  serverUrl: string
  path: string
  port?: number
  username?: string
  password?: string
}

export async function resolveFTP(params: FTPParams): Promise<ResolvedSource> {
  const query = new URLSearchParams({
    serverUrl: params.serverUrl,
    path: params.path,
    ...(params.username ? { username: params.username } : {}),
    ...(params.password ? { password: params.password } : {}),
    ...(params.port ? { port: String(params.port) } : {}),
  }).toString()
  const res = await apiFetch(`/api/stream/resolve-ftp?${query}`)
  const data = await safeJson<{
    success: boolean
    message?: string
    title?: string
    videoUrl?: string
    format?: MediaFormat
    duration?: number
  }>(res, { success: false })
  if (!res.ok || !data.success || !data.videoUrl) {
    throw new Error(data.message || t('解析 FTP 文件失败'))
  }
  return {
    title: data.title,
    videoUrl: data.videoUrl,
    format: data.format || 'mp4',
    duration: data.duration,
  }
}

/** 走后端免认证代理加载 B站 CDN 图片，绕过 Referer/CORS 限制 */
export function buildBilibiliImageProxyUrl(originalUrl: string): string {
  if (!originalUrl) return ''
  return `${getApiUrl()}/api/stream/proxy-image?url=${encodeURIComponent(originalUrl)}`
}

/** 判断是否为 B站 CDN 图片地址，决定是否走 proxy-image 绕过防盗链与 ORB 限制 */
export function isBilibiliImageUrl(url: string): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return ['hdslb.com', 'bilivideo.com', 'biliimg.com', 'bilibili.com'].some(
      (domain) =>
        parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`)
    )
  } catch {
    return false
  }
}
