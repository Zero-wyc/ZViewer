/**
 * URL 代理策略中心：引擎只调用 resolveProxyUrl(url, headers, format)，由本模块按 URL 特征决定最终地址
 * B站 DASH m4s 与带防盗链 headers 的源走服务器代理；B站 MP4 仅 platform=html5 免防盗链可直连
 * 其他源直连，服务器只承载信令与元数据
 */

import { getApiUrl } from '@/lib/api'

/**
 * B站媒体 CDN 域名白名单（host 精确或子域后缀匹配）
 * 与后端 services/bilibili/cdn.ts 的 HTTPS_CAPABLE_BILIBILI_DOMAINS 保持一致
 */
const BILIBILI_MEDIA_HOST_SUFFIXES = [
  'bilibili.com',
  'bilivideo.com',
  'hdslb.com',
  'biliimg.com',
  'bstatic.com',
  'mountaintoys.cn',
  'pili-video.com',
  'boss-pgc.com',
  // PCDN / 自建边缘节点同样校验 Referer
  'solseed.cn',
  'szbdyd.com',
  'bilivideo.cn',
] as const

/** B站 媒体防盗链要求的 Referer（代理转发未收录域名时显式带上） */
const BILIBILI_REFERER = 'https://www.bilibili.com'

/** akamaized 为共享 CDN，仅精确白名单 B站 海外边缘节点 */
const BILIBILI_MEDIA_HOST_EXACT: readonly string[] = [
  'upos-hz-mirrorakam.akamaized.net',
]

/**
 * 判断 URL 是否为 B站 CDN 媒体地址，覆盖官方、mcdn、第三方边缘与 akamaized 海外节点
 * 是否需要代理还取决于请求方式与 URL 形态，由调用方结合 format 判断
 */
export function isBilibiliMediaUrl(url: string): boolean {
  try {
    const u = new URL(url, window.location.origin)
    const host = u.hostname.toLowerCase()
    // 本站自身 API 与本地协议直接放行
    if (
      host === window.location.hostname ||
      u.protocol === 'blob:' ||
      u.protocol === 'data:'
    ) {
      return false
    }
    return (
      BILIBILI_MEDIA_HOST_SUFFIXES.some(
        (domain) => host === domain || host.endsWith(`.${domain}`)
      ) || BILIBILI_MEDIA_HOST_EXACT.includes(host)
    )
  } catch {
    return false
  }
}

/**
 * B站 MP4 直链是否免防盗链：CDN 按 playurl 请求的 platform 参数决定
 * platform=html5（UGC html5 产物）免防盗链，其余形态强制校验 Referer 为 bilibili.com 域
 * 浏览器无法伪造该 Referer，只能由服务器代理注入
 */
function isAntileechFreeBilibiliMp4Url(url: string): boolean {
  try {
    return new URL(url).searchParams.get('platform') === 'html5'
  } catch {
    return false
  }
}

/**
 * 判断 URL 是否为本站自身地址（API、blob、data），这类地址不代理
 * 用 origin 比较而非 hostname：同域不同端口的源站（如 OpenList）不是本站后端
 */
export function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url, window.location.origin)
    if (u.protocol === 'blob:' || u.protocol === 'data:') return true
    return u.origin === window.location.origin
  } catch {
    return false
  }
}

/** 判断 URL 是否为相对路径，相对路径自动走本站后端 */
export function isRelativeUrl(url: string): boolean {
  if (!url) return false
  return url.startsWith('/') && !url.startsWith('//')
}

/**
 * 判断 URL 是否为本地 CLI 代理地址（127.0.0.1 / localhost）
 * 它跨域且不需要 credentials，带 Cookie 会被 CORS 拒绝
 */
export function isCliProxyUrl(url: string): boolean {
  if (!url) return false
  return (
    (url.startsWith('http://127.0.0.1:') ||
      url.startsWith('http://localhost:')) &&
    url.includes('/proxy?url=')
  )
}

/**
 * 把同主机不同 origin 的本站 API 绝对地址改写为相对路径
 * 否则会被混合内容分支误包一层服务器代理（代理再请求自己）
 *
 * @returns 改写后的相对路径；非本站 API 绝对地址返回 null
 */
function rewriteSameHostApiUrl(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol === window.location.protocol) return null
    if (u.hostname.toLowerCase() !== window.location.hostname.toLowerCase()) {
      return null
    }
    if (!u.pathname.startsWith('/api/')) return null
    return `${u.pathname}${u.search}`
  } catch {
    return null
  }
}

/** 从 localStorage 读取 access token，非浏览器环境返回空串 */
function getStoredToken(): string {
  try {
    return localStorage.getItem('zviewer-access-token') || ''
  } catch {
    return ''
  }
}

/**
 * 为本站 /api/ 路径 URL 附加 access token 查询参数
 * HTTP 下后端不写 auth cookie，而 <video> / MSE / hls.js 请求无法设置 Authorization header
 * 非 /api/、已带 token 或无 token 时原样返回
 */
export function appendAuthToken(url: string): string {
  let hasQuery: boolean
  try {
    const pageOrigin = window.location.origin
    const u = new URL(url, pageOrigin)
    if (u.origin !== pageOrigin) {
      let apiOrigin = pageOrigin
      try {
        apiOrigin = new URL(getApiUrl(), pageOrigin).origin
      } catch {
        // 自定义 API 地址无效时只信任当前页面
      }
      if (u.origin !== apiOrigin) return url
    }
    if (!u.pathname.startsWith('/api/')) return url
    if (u.searchParams.has('token')) return url
    hasQuery = !!u.search
  } catch {
    // 非法 URL，原样返回
    return url
  }
  const token = getStoredToken()
  if (!token) return url
  const hash = url.indexOf('#')
  const target = hash < 0 ? url : url.slice(0, hash)
  return `${target}${hasQuery ? '&' : '?'}token=${encodeURIComponent(token)}${hash < 0 ? '' : url.slice(hash)}`
}

/**
 * 包装为后端代理 URL（相对路径），后端会补 Referer/User-Agent 并透传 Range
 * 同域以便携带 cookie；token 放查询参数，供无法设置 Authorization 的媒体请求认证
 *
 * @param referer 显式覆盖代理转发时的 Referer
 */
export function buildProxyUrl(url: string, referer?: string): string {
  // 未收录的新边缘/PCDN 节点在这里显式声明 Referer，避免防盗链 403
  const refererParam = referer ? `&referer=${encodeURIComponent(referer)}` : ''
  const token = getStoredToken()
  const tokenParam = token ? `&token=${encodeURIComponent(token)}` : ''
  return `/api/stream/proxy?url=${encodeURIComponent(url)}${tokenParam}${refererParam}`
}

/** 统一媒体路由决策结果 */
export interface ResolvedMediaRoute {
  /** 实际请求的 URL（原 URL 或代理 URL） */
  url: string
  /** 直连失败时是否允许回退服务器代理；本站、相对路径、CLI 与已代理返回 false */
  allowFallback: boolean
}

/**
 * 统一代理策略：决定最终请求地址与直连失败时是否允许回退服务器代理
 * 本站/相对路径/CLI 代理/带防盗链 headers/B站 DASH/http 跨域（https 页面）各有确定分支
 * format 已知时按 format 判断，不用 URL 特征猜，避免 MP4 URL 被误判为 DASH
 *
 * @param options.noProxyFallback 挂载直链模式跳过混合内容代理分支
 * @param options.liveDirect 直播选 CLI 线路但 URL 未包装时退回服务器中转
 */
export function resolveMediaRoute(
  url: string,
  headers?: Record<string, string>,
  format?: string,
  options?: { noProxyFallback?: boolean; liveDirect?: boolean }
): ResolvedMediaRoute {
  if (!url) return { url, allowFallback: false }

  // 本站 URL / blob / data 永不代理；/api/ 需附加 token，媒体标签无法设置 Authorization
  if (isLocalUrl(url))
    return { url: appendAuthToken(url), allowFallback: false }

  // 相对路径自动走本站后端，同样附加 token
  if (isRelativeUrl(url)) {
    return { url: appendAuthToken(url), allowFallback: false }
  }

  // CLI 本地代理原样直连：127.0.0.1 / localhost 不受混合内容限制，包成服务器代理会失效
  if (isCliProxyUrl(url)) return { url, allowFallback: false }

  // 同主机不同 origin 的本站 API 改写为相对路径直连
  const sameHostApi = rewriteSameHostApiUrl(url)
  if (sameHostApi) {
    return { url: appendAuthToken(sameHostApi), allowFallback: false }
  }

  const hasHeaders = !!(headers && Object.keys(headers).length > 0)
  const isBili = isBilibiliMediaUrl(url)

  // 直播 CLI 线路：能走到这里说明本机没有 CLI，B站 直播 CDN 防盗链，退回服务器中转
  if (isBili && options?.liveDirect === true) {
    console.warn('[url-proxy] 直播 CLI 线路但 URL 未包装，退回服务器中转:', {
      url: url.slice(0, 80),
    })
    return { url: buildProxyUrl(url), allowFallback: false }
  }

  // 带防盗链 headers：浏览器无法设置 forbidden header，必须走服务器代理
  if (hasHeaders) {
    console.warn('[url-proxy] 走服务器代理(headers):', {
      url: url.slice(0, 80),
      format,
      hasHeaders,
    })
    return {
      url: buildProxyUrl(url, isBili ? BILIBILI_REFERER : undefined),
      allowFallback: false,
    }
  }

  if (isBili) {
    // format 已知时按 format 判断，不用 URL 特征，避免 MP4 URL 含 /dash/ 时被误判
    const isDashStream =
      format === 'dash' ||
      format === 'm4s' ||
      (!format &&
        (url.toLowerCase().includes('.m4s') ||
          url.toLowerCase().includes('/dash/')))

    if (isDashStream) {
      // B站 DASH m4s 流：有防盗链 + 无 CORS，必须走服务器代理
      return { url: buildProxyUrl(url, BILIBILI_REFERER), allowFallback: false }
    }
    // B站 MP4：仅 platform=html5 可直连并允许一次代理重试；其余形态强制校验 Referer，直接走代理
    if (!isAntileechFreeBilibiliMp4Url(url)) {
      return { url: buildProxyUrl(url, BILIBILI_REFERER), allowFallback: false }
    }
    return { url, allowFallback: true }
  }

  // 混合内容防护：https 页面下 http 跨域会被强制升级为 https，源站不支持 TLS 必然失败
  // 直接走服务器代理；挂载直链模式（noProxyFallback）跳过，保持源站直传语义
  if (
    window.location.protocol === 'https:' &&
    options?.noProxyFallback !== true
  ) {
    try {
      if (new URL(url).protocol === 'http:') {
        console.warn(
          '[url-proxy] https 页面下的 http 跨域源（源站不支持 TLS，配置期已探测），走服务器代理:',
          url.slice(0, 80)
        )
        return { url: buildProxyUrl(url), allowFallback: false }
      }
    } catch {
      /* 非法 URL，按原策略继续 */
    }
  }

  // 其他跨域 URL 直连，失败允许一次代理重试
  return { url, allowFallback: true }
}

/** 只返回最终请求地址，由 resolveMediaRoute 决策 */
export function resolveProxyUrl(
  url: string,
  headers?: Record<string, string>,
  format?: string,
  options?: { noProxyFallback?: boolean; liveDirect?: boolean }
): string {
  return resolveMediaRoute(url, headers, format, options).url
}
