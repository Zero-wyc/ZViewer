/** ani-subs API 客户端：对接 /api/stream/anisubs/*，独立于 resolveSource.ts 的 Anime* API */

import { buildAntileechProxyUrl } from '@/lib/antileech-proxy-url'
import { apiFetch, getApiUrl } from '@/lib/api'
import type {
  AniSubsSource,
  AniSubsSearchResult,
  AniSubsEpisode,
  AniSubsResolvedSource,
} from './types'
import { t } from '@/i18n'

const getBaseUrl = () => `${getApiUrl()}/api/stream/anisubs`

/** 列出可用数据源 */
export async function getAniSubsSources(): Promise<AniSubsSource[]> {
  const res = await apiFetch(`${getBaseUrl()}/sources`)
  const data = (await res.json()) as {
    success: boolean
    message?: string
    sources?: AniSubsSource[]
  }
  if (!res.ok || !data.success || !Array.isArray(data.sources)) {
    throw new Error(data.message || t('获取数据源失败'))
  }
  return data.sources
}

/** 搜索番剧 */
export async function searchAniSubs(
  source: string,
  keyword: string
): Promise<AniSubsSearchResult[]> {
  const res = await apiFetch(
    `${getBaseUrl()}/search?source=${encodeURIComponent(source)}&keyword=${encodeURIComponent(keyword)}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    results?: AniSubsSearchResult[]
  }
  if (!res.ok || !data.success || !Array.isArray(data.results)) {
    throw new Error(data.message || t('搜索失败'))
  }
  return data.results
}

/** 聚合搜索全部源：结果自带 source 与 sourceName，详情/选集必须路由回 source */
export async function searchAllAniSubs(
  keyword: string
): Promise<AniSubsSearchResult[]> {
  const res = await apiFetch(
    `${getBaseUrl()}/search-all?keyword=${encodeURIComponent(keyword)}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    results?: AniSubsSearchResult[]
  }
  if (!res.ok || !data.success || !Array.isArray(data.results)) {
    throw new Error(data.message || t('聚合搜索失败'))
  }
  return data.results
}

/** 获取集数列表 */
export async function getAniSubsEpisodes(
  source: string,
  identifier: string
): Promise<AniSubsEpisode[]> {
  const res = await apiFetch(
    `${getBaseUrl()}/episodes?source=${encodeURIComponent(source)}&identifier=${encodeURIComponent(identifier)}`
  )
  const data = (await res.json()) as {
    success: boolean
    message?: string
    episodes?: AniSubsEpisode[]
  }
  if (!res.ok || !data.success || !Array.isArray(data.episodes)) {
    throw new Error(data.message || t('获取集数失败'))
  }
  return data.episodes
}

/** 解析播放地址 */
export async function resolveAniSubsEpisode(
  source: string,
  episode: AniSubsEpisode
): Promise<AniSubsResolvedSource> {
  const res = await apiFetch(`${getBaseUrl()}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, episode }),
  })
  const data = (await res.json()) as {
    success: boolean
    message?: string
    url?: string
    headers?: Record<string, string>
    format?: AniSubsResolvedSource['format']
  }
  if (!res.ok || !data.success || !data.url) {
    throw new Error(data.message || t('解析播放地址失败'))
  }
  return {
    url: data.url,
    headers: data.headers,
    format: data.format,
  }
}

/** 构建代理 URL：防盗链 headers 编码进查询参数；用相对路径避免跨域自代理环；@param force 无 headers 也强制代理 */
export function buildAniSubsProxyUrl(
  url: string,
  headers?: Record<string, string>,
  force = false
): string {
  return buildAntileechProxyUrl('anisubs', url, headers, {
    force,
    relative: true,
  })
}
