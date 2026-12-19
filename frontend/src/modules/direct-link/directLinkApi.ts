import type { ProxyModule } from './types'
import { apiFetch } from '@/lib/api'
import { t } from '@/i18n'

/**
 * 直链与服务器中转的统一决策层
 *
 * 中转模式所有挂载源共用 buildProxyUrl；直链由各挂载源模块自行实现
 * fetchXxxDirectUrl（OpenList/AList 签名直链、WebDAV 拼接、Emby 带 api_key）。
 * resolvePlaybackUrl 是播放与添加时的唯一入口，按 movie.directLink 选路径。
 */

/**
 * 构建代理播放 URL，返回相对路径
 *
 * 相对路径让 video 请求经反向代理到后端、同域带 cookie，也不会把开发环境的
 * localhost 地址写进数据库。代理模式下 movie.service.ts 会再改写为
 * /api/{source}/stream?movieId={id}
 *
 * @param module webdav / openlist / emby / jellyfin
 * @param params 查询参数，如 { mountId: 1, path: '/video.mp4' }
 */
export function buildProxyUrl(
  module: ProxyModule,
  params: Record<string, string | number>
): string {
  const query = new URLSearchParams(
    Object.entries(params).reduce(
      (acc, [k, v]) => {
        acc[k] = String(v)
        return acc
      },
      {} as Record<string, string>
    )
  ).toString()
  return `/api/${module}/proxy?${query}`
}

/** 可播放影片的最小字段（直链决策所需） */
export interface PlayableMovieLike {
  url: string
  directLink?: boolean
  source?: string | null
}

/**
 * 是否使用直链模式
 *
 * @param source 来源类型，bilibili 等内部源视为非直链
 * @param directLink 直链标记
 */
export function isDirectLink(
  source: string | null | undefined,
  directLink?: boolean
): boolean {
  if (directLink !== true) return false
  // 内部源（bilibili、mp4 直链输入等）不参与挂载直链判定
  return (
    source === 'webdav' ||
    source === 'openlist' ||
    source === 'emby' ||
    source === 'jellyfin'
  )
}

/**
 * 解析影片的最终播放 URL
 *
 * 直链模式直接返回 movie.url；代理模式下 movie.url 已由后端在创建时重写为
 * /api/{source}/stream?movieId={id}，直接返回即可，保证观众也能播。
 * 历史数据仍是 /api/{module}/proxy?mountId=... 形态时用 fallback 重新构建。
 *
 * @param movie 影片对象
 * @param fallback 历史影片无 stream URL 时的代理参数
 */
export function resolvePlaybackUrl(
  movie: PlayableMovieLike,
  fallback?: { module: ProxyModule; params: Record<string, string | number> }
): string {
  if (isDirectLink(movie.source, movie.directLink)) {
    return movie.url
  }
  // 已是 /stream? 形态或普通绝对/相对 URL，直接用
  if (movie.url.includes('/stream?') || !fallback) {
    return movie.url
  }
  return buildProxyUrl(fallback.module, fallback.params)
}

/**
 * 按影片记录实时解析新鲜直链
 *
 * movie.url 是添加影片那一刻的快照，AList 签名直链会过期、源站地址可能变化；
 * 后端按影片反查挂载重新获取（5 分钟 TTL 缓存 + 单飞去重）。
 *
 * @throws 影片不存在、挂载缺失或源站不可达时抛错，调用方应回退固化 movie.url
 */
export async function resolveMovieDirectUrl(
  movieId: number,
  options?: { force?: boolean }
): Promise<string> {
  const query = new URLSearchParams({ movieId: String(movieId) })
  if (options?.force) query.set('refresh', '1')
  const res = await apiFetch(`/api/direct-resolve/movie?${query.toString()}`)
  const data = (await res.json()) as {
    success: boolean
    message?: string
    directUrl?: string
  }
  if (!res.ok || !data.success || !data.directUrl) {
    throw new Error(data.message || t('实时解析直链失败'))
  }
  return data.directUrl
}
