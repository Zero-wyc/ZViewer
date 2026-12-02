import * as api from '@/lib/api'
import { t } from '@/i18n'
export * from '@/lib/api'

export class MusicServiceError extends Error {
  readonly status: number
  readonly code?: string | number
  constructor(message: string, status: number, code?: string | number) {
    super(message)
    this.name = 'MusicServiceError'
    this.status = status
    this.code = code
  }
}
async function inspect(url: string | URL, response: Response, data?: unknown) {
  if (!String(url).includes('/api/music/')) return
  if (response.ok && !response.headers.get('content-type')?.includes('json'))
    return
  const body = (
    data === undefined
      ? await response
          .clone()
          .json()
          .catch(() => null)
      : data
  ) as { code?: string | number; message?: string } | null
  if (!response.ok)
    throw new MusicServiceError(
      body?.message || t('网易云请求失败，请重试'),
      response.status,
      body?.code
    )
  // 单个请求成功不能掩盖其它区块的错误
}
export async function apiGet<T = unknown>(
  url: string,
  options?: Parameters<typeof api.apiGet>[1]
) {
  const result = await api.apiGet<T>(url, requestOptions(url, options))
  await inspect(url, result.response, result.data)
  return result
}
export async function apiPost<T = unknown>(
  url: string,
  body?: unknown,
  options?: Parameters<typeof api.apiPost>[2]
) {
  const result = await api.apiPost<T>(url, body, requestOptions(url, options))
  await inspect(url, result.response, result.data)
  return result
}
export const apiFetch: typeof api.apiFetch = async (url, options) => {
  const result = await api.apiFetch(url, requestOptions(url, options))
  await inspect(url, result)
  return result
}

function requestOptions(
  url: string | URL,
  options?: Parameters<typeof api.apiFetch>[1]
) {
  // 这些可选鉴权端点会原样返回上游账号的 401/403，
  // 不能让它触发刷新或清除 ZViewer 会话
  const upstream = /\/api\/music\/(ncm\/|stream[?]|song-quality[?])/.test(
    String(url)
  )
  return upstream ? { ...options, _retried: true } : options
}
