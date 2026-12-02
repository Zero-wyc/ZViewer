/**
 * 直链加载链路的链接获取层，direct 与 videojs10 引擎共用
 *
 * 两个引擎的 URL 决策、前置校验、降级与代理备选、时长探测一致，只有执行层不同：
 * direct 用 video.src / load()，videojs10 用 media API。这里不含播放控制。
 */
import type { PlayerSource } from '../types'
import { resolveMediaRoute } from '../services/url-proxy'
import { formatVideoLoadError } from '../utils'
import { t } from '@/i18n'

/** metadata 等待超时，毫秒；网络挂起时避免 attach 永久 pending */
export const METADATA_TIMEOUT_MS = 30_000

/** HEAD 时长探测超时，毫秒 */
const HEAD_TIMEOUT_MS = 5_000

/**
 * 等待 metadata 的最小结构；HTMLVideoElement 与 v10 的 HTMLVideoAdapter 均满足
 */
export interface MetadataWaitTarget {
  readonly readyState: number
  readonly error: { code?: number; message?: string } | null
  addEventListener(
    type: string,
    listener: EventListener,
    options?: AddEventListenerOptions
  ): void
  removeEventListener(type: string, listener: EventListener): void
}

/**
 * 等待 metadata 就绪或 error 事件，带超时
 *
 * error 与超时都 reject，让上层串行队列与代理回退继续执行；error 文案经
 * formatVideoLoadError 映射，直链模式下直接展示给用户。
 */
export function waitForMetadataOrError(
  target: MetadataWaitTarget
): Promise<void> {
  if (target.readyState >= 1) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(
        new Error(
          t('加载超时：源站 {{value}}s 无响应', {
            value: Math.round(METADATA_TIMEOUT_MS / 1000),
          })
        )
      )
    }, METADATA_TIMEOUT_MS)
    const cleanup = () => {
      clearTimeout(timer)
      target.removeEventListener('loadedmetadata', onLoaded)
      target.removeEventListener('error', onError)
    }
    const onLoaded = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      // 直链模式不回退代理，此文案会经 message.error 直接展示给用户
      reject(new Error(formatVideoLoadError(target.error?.code)))
    }
    target.addEventListener('loadedmetadata', onLoaded, { once: true })
    target.addEventListener('error', onError, { once: true })
  })
}

/**
 * 补发 HEAD 求 X-Content-Duration，仅转码流 duration 为 Infinity 时调用
 *
 * 对最终加载的 URL 探测，回退代理后为 proxyUrl，避免直连 URL 因 CORS 拿不到结果。
 */
export async function probeContentDuration(
  url: string,
  video: HTMLVideoElement
): Promise<void> {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
    })
    const contentDuration = res.headers.get('X-Content-Duration')
    if (contentDuration) {
      const d = parseFloat(contentDuration)
      if (Number.isFinite(d) && d > 0) {
        video.dataset.serverDuration = d.toString()
      }
    }
  } catch {
    // 失败或超时静默跳过
  }
}

/**
 * 挂载直链源的前置校验：HTTPS 页面下的 http 直链必然失败
 *
 * 混合内容策略会把 http 强制升级到同端口 https，源站无 TLS 时握手失败
 * （ERR_SSL_PROTOCOL_ERROR），所以在发请求前给出修复指引。
 * hls 引擎共用：m3u8 直链同样不能在 https 页面下静默走服务器代理。
 *
 * @throws Error 带修复指引的错误；非该场景正常返回
 */
export function assertDirectLinkReachable(
  targetUrl: string,
  noProxyFallback: boolean
): void {
  if (!noProxyFallback) return
  if (window.location.protocol !== 'https:') return
  let u: URL
  try {
    u = new URL(targetUrl)
  } catch {
    return
  }
  if (u.protocol !== 'http:') return
  throw new Error(
    t(
      '直链播放失败：源站为 HTTP（{{host}}），HTTPS 页面下浏览器会强制升级协议导致无法直连。',
      { host: u.host }
    ) + t('解决方式：使用支持 HTTPS 的源地址，或开启服务器中转后重新添加影片')
  )
}

/** 一次 attach 的全部链接层决策结果 */
export interface DirectLoadPlan {
  /** 首选加载地址，已过代理决策与 token 附加 */
  targetUrl: string
  /** 直连失败是否允许回退服务器代理 */
  fallback: boolean
  /** http 降级地址，仅 http 页面 + 挂载直链时存在 */
  httpDowngradeUrl: string | null
}

/**
 * 直链链接获取：决策最终请求地址与全部备选路径
 *
 * 代理策略由 url-proxy.ts 按 URL 特征与源格式决定；noProxyFallback 跳过代理
 * 分支，保持源站直传。存量影片可能持有已被移除 TLS 的 https 直链，http 页面
 * 下降级回 http 即可重新直连。
 */
export function resolveDirectLoadPlan(source: PlayerSource): DirectLoadPlan {
  const route = resolveMediaRoute(source.url, source.headers, source.format, {
    noProxyFallback: source.noProxyFallback === true,
  })
  const targetUrl = route.url

  assertDirectLinkReachable(targetUrl, source.noProxyFallback === true)

  // 挂载直链模式不回退代理，否则服务器带宽跑满且掩盖直链问题
  const fallback = source.noProxyFallback !== true && route.allowFallback

  let httpDowngradeUrl: string | null = null
  if (
    source.noProxyFallback === true &&
    typeof window !== 'undefined' &&
    window.location.protocol === 'http:'
  ) {
    try {
      const u = new URL(targetUrl)
      if (
        u.protocol === 'https:' &&
        !['127.0.0.1', 'localhost', '::1'].includes(u.hostname)
      ) {
        u.protocol = 'http:'
        httpDowngradeUrl = u.toString()
      }
    } catch {
      /* 非法 URL */
    }
  }

  return { targetUrl, fallback, httpDowngradeUrl }
}

/**
 * MKV 原生直连超时的文案规范化
 *
 * MKV 30s 内无 metadata 多为编码不被原生支持（HEVC / FLAC 在 Firefox 无解），
 * 命中时返回带指引的错误，其他场景返回 null。
 */
export function normalizeMkvTimeoutError(
  err: unknown,
  source: PlayerSource
): Error | null {
  if (
    err instanceof Error &&
    err.message.startsWith('加载超时') &&
    source.format === 'mkv' &&
    source.playsvideoEnabled === false
  ) {
    return new Error(
      t(
        '加载超时：该 MKV 的编码（如 HEVC 视频 / FLAC 音轨）大概率不被当前浏览器原生支持，'
      ) + t('可在该影片的解析设置中开启「浏览器转码引擎」后重试'),
      { cause: err }
    )
  }
  return null
}
