import { getApiUrl } from './api'

export interface AntileechProxyUrlOptions {
  /** 无 headers 时也强制走代理 */
  force?: boolean
  /** 生成相对路径，由 vite proxy 转发 */
  relative?: boolean
}

/** 构造防盗链代理 URL（/api/stream/{module}/proxy），headers 编码进 query */
export function buildAntileechProxyUrl(
  module: string,
  url: string,
  headers?: Record<string, string>,
  opts: AntileechProxyUrlOptions = {}
): string {
  const { force = false, relative = false } = opts
  if (!force && (!headers || Object.keys(headers).length === 0)) return url
  const params = new URLSearchParams({ url })
  if (headers?.Referer) params.set('referer', headers.Referer)
  if (headers?.['User-Agent']) params.set('userAgent', headers['User-Agent'])
  if (headers?.Origin) params.set('origin', headers.Origin)
  if (headers?.Cookie) params.set('cookie', headers.Cookie)
  const base = relative ? '' : getApiUrl()
  return `${base}/api/stream/${module}/proxy?${params.toString()}`
}
