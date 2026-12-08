/**
 * HLS 引擎：hls.js 把 m3u8 挂到 <video>
 *
 * Safari（含 iOS）原生支持 HLS 时直接设 src，其余浏览器走 hls.js（MSE 封装）。
 * MANIFEST_PARSED 后 resolve，cleanup 销毁实例。
 * ProxyLoader 拦截 hls.js 的全部请求（主清单、子清单、分片、密钥），把跨域 URL
 * 包装成服务器代理绕过 CORS；noProxyFallback 直链模式改走源站直连。
 */
import Hls from 'hls.js'
import type { HlsConfig } from 'hls.js'
import { getApiUrl } from '@/lib/api'
import {
  readHlsProxySource,
  buildHlsProxyRequest,
  isServerApiUrl,
} from '../services/hls-proxy'
import type { PlayerEngine, PlayerSource, EngineAttachResult } from '../types'
import { resetVideoElement, waitForMetadata } from '../utils'
import { assertDirectLinkReachable } from './direct-route'
import {
  resolveProxyUrl,
  isLocalUrl,
  isRelativeUrl,
  isCliProxyUrl,
  buildProxyUrl,
  appendAuthToken,
} from '../services/url-proxy'
import { isCmsProxyEndpoint, filterM3u8AdSegments } from './hls-ad-filter'
import { message } from '@/components/ui/message'
import { t } from '@/i18n'

/** 浏览器是否原生支持 HLS */
function canPlayNativeHls(video: HTMLVideoElement): boolean {
  return video.canPlayType('application/vnd.apple.mpegurl') !== ''
}

/**
 * 自定义 ProxyLoader：拦截 hls.js 的网络请求，跨域 URL 包装为服务器代理
 *
 * 继承 Hls.DefaultConfig.loader（通常为 FetchLoader），只在 load 入口改 context.url。
 * 加载完成后必须把 context.url 与 response.url 恢复为原始 URL，否则 hls.js 会用
 * 代理 URL 解析 m3u8 相对路径，拼出错误的分片地址。
 * noProxyFallback 时保持源站直连，CORS 或防盗链失败由 hls.js fatal error 抛出。
 * liveDirect 时 URL 应已由上游包成本机 CLI 代理；走到这里仍是裸 CDN 地址说明
 * 没有可用 CLI，由 url-proxy 退回服务器中转（B站直播 CDN 有防盗链）。
 */
function createProxyLoader(
  sourceUrl: string,
  headers?: Record<string, string>,
  noProxyFallback?: boolean,
  liveDirect?: boolean
) {
  const BaseLoader = Hls.DefaultConfig.loader
  const logicalUrl = (value: string) => value
  const transportUrl = (value: string) => value
  const apiBase = getApiUrl()
  const proxySource = readHlsProxySource(logicalUrl(sourceUrl), apiBase)
  // 广告过滤只对 CMS 采集源代理链路生效（见 hls-ad-filter.ts）
  const adFilterEnabled = proxySource
    ? isCmsProxyEndpoint(proxySource.endpoint)
    : false

  return class ProxyLoader extends BaseLoader {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    load(context: any, config: any, callbacks: any): void {
      const originalUrl = context.url
      const logical = logicalUrl(originalUrl)
      const proxyRequest = readHlsProxySource(logical, apiBase)
      const manifestBaseUrl = proxyRequest?.url ?? logical
      if (
        isServerApiUrl(logical, apiBase) ||
        isLocalUrl(logical) ||
        isRelativeUrl(logical)
      ) {
        // Includes Kazumi/AniSubs proxies: never proxy our own authenticated API.
        context.url = transportUrl(originalUrl)
      } else if (proxySource) {
        // Child playlists, segments, maps and keys inherit the same proxy headers.
        context.url = transportUrl(
          buildHlsProxyRequest(manifestBaseUrl, proxySource)
        )
      } else if (noProxyFallback || liveDirect) {
        // 直链模式 / 直播 CLI 线路：子清单、分片、密钥一律原样，
        // hls.js 按原始 URL 解析相对路径
        context.url = transportUrl(originalUrl)
      } else if (isCliProxyUrl(logical)) {
        // CLI 已把清单里的子清单、分片、密钥全部改写成本机代理地址
        // （见 CLI 的 rewriteTwitchPlaylist），这里若再包一层服务器代理，
        // 服务器就会去请求它自己的 127.0.0.1 —— 往期直播走 CLI 线路时正是
        // 卡在这一步：主清单能播，子清单 502。
        context.url = transportUrl(originalUrl)
      } else {
        context.url = headers
          ? resolveProxyUrl(originalUrl, headers, 'hls')
          : buildProxyUrl(originalUrl)
      }
      context.url = appendAuthToken(context.url)
      if (
        proxyRequest ||
        context.url !== originalUrl ||
        manifestBaseUrl !== originalUrl
      ) {
        const originalOnSuccess = callbacks.onSuccess
        // hls.js callback order: response, stats, context, networkDetails.
        // Restore both URL fields before it resolves any relative playlist URI.
        // hls.js 回调参数无公开类型定义，沿用 any 直传
        /* eslint-disable @typescript-eslint/no-explicit-any */
        callbacks.onSuccess = (
          response: any,
          stats: any,
          ctx: any,
          networkDetails: any
        ) => {
          if (response) response.url = manifestBaseUrl
          if (ctx) ctx.url = manifestBaseUrl
          // CMS 播放列表：hls.js 解析前剔除疑似广告分片（仅文本清单）
          if (
            adFilterEnabled &&
            ctx?.type !== 'fragment' &&
            typeof response?.data === 'string' &&
            response.data.startsWith('#EXTM3U')
          ) {
            response.data = filterM3u8AdSegments(response.data, manifestBaseUrl)
          }
          originalOnSuccess(response, stats, ctx, networkDetails)
        }
        /* eslint-enable @typescript-eslint/no-explicit-any */
      }
      super.load(context, config, callbacks)
    }
  }
}

/**
 * hls.js 配置：直播与点播的缓冲策略分开
 *
 * 两者对「起播快」的定义不同：
 * - 直播的起播位置由 liveSyncDurationCount 决定（离直播边缘几个分片）。
 *   Twitch / B站 都是 2s 分片，默认 3 片 = 6s 缓冲，起播要多等 2 片、
 *   延迟也多 2s；降到 2 片省 2s，同时用 liveMaxLatencyDurationCount 兜住
 *   抖动（超出 6 片才强制跳回边缘）。
 * - 点播从 0 开始，起播只受「首个分片 + level 解析」影响，所以保持
 *   前向 30s / 硬上限 120s：hls.js 默认 maxMaxBufferLength=600s、
 *   backBufferLength=Infinity，长片会把 MSE 攒到 GB 级内存。
 *
 * startFragPrefetch 对两者都是纯收益：不等 level 解析完就先取首个分片，
 * 省掉一次串行的 level → fragment 往返。
 */
function buildHlsConfig(
  isLive: boolean,
  opts: { loader: HlsConfig['loader'] }
): Partial<HlsConfig> {
  return {
    enableWorker: true,
    // Twitch 不是 LL-HLS（清单里没有 EXT-X-PART），lowLatencyMode 只改变
    // 追播策略；直播延迟交给 liveSyncDurationCount 控制
    lowLatencyMode: false,
    loader: opts.loader,
    startFragPrefetch: true,
    // 清单里都带 BANDWIDTH，先用保守初值选码率，省掉 hls.js 起播前的
    // 实测带宽请求（额外一个 RTT）。
    //
    // 点播的初值刻意压到 900kbps（落在 360p / 709kbps 这一档）：Twitch 录播
    // 是 12.5s 一段、码率 0.7~8.4Mbps，首片必须先完整下完才能解码，
    // 1080p 首片 13MB 要 5~20s，480p 2.3MB 也要 3s 上下；360p 首片 1.1MB
    // 约 1.3s 出画面，随后 ABR 按实测带宽升到 480p/720p，画质在 2~3s 内追上。
    // 直播分片只有 2s，无需为起播牺牲清晰度，保持 1.5Mbps。
    abrEwmaDefaultEstimate: isLive ? 1_500_000 : 900_000,
    ...(isLive
      ? {
          liveSyncDurationCount: 2,
          liveMaxLatencyDurationCount: 6,
          // 追到边缘时最多 1.5 倍速，避免直接跳帧
          maxLiveSyncPlaybackRate: 1.5,
          maxBufferLength: 20,
          maxMaxBufferLength: 60,
          backBufferLength: 30,
          // 直播清单拿得慢意味着这段线路有问题，早点失败好回退
          manifestLoadingTimeOut: 8000,
        }
      : {
          maxBufferLength: 30,
          maxMaxBufferLength: 120,
          backBufferLength: 90,
        }),
  }
}

/** 等待 hls.js 加载 m3u8 清单完成或失败，带超时 */
function waitForHlsReady(hls: Hls, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false

    const onManifestParsed = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const onError = (
      _event: string,
      data: { type: string; details: string; fatal: boolean; url?: string }
    ) => {
      if (settled) return
      // 非致命错误交给 hls.js 自行恢复
      if (!data.fatal) return
      settled = true
      cleanup()
      reject(
        new Error(
          t('HLS加载失败: type={{type}} details={{details}} url={{value}}', {
            type: data.type,
            details: data.details,
            value: data.url?.slice(0, 80),
          })
        )
      )
    }

    const onTimeout = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(t('HLS加载超时({{timeoutMs}}ms)', { timeoutMs })))
    }

    function cleanup() {
      hls.off(Hls.Events.MANIFEST_PARSED, onManifestParsed)
      hls.off(Hls.Events.ERROR, onError)
      clearTimeout(timer)
    }

    hls.on(Hls.Events.MANIFEST_PARSED, onManifestParsed)
    hls.on(Hls.Events.ERROR, onError)
    const timer = setTimeout(onTimeout, timeoutMs)
  })
}

export const hlsEngine: PlayerEngine = {
  type: 'hls',

  async attach(
    video: HTMLVideoElement,
    source: PlayerSource
  ): Promise<EngineAttachResult> {
    resetVideoElement(video)

    const noProxyFallback = source.noProxyFallback === true
    // 线路=CLI：URL 应已由上游包成本机 CLI 代理。
    // 上游（useVideoSource.toPlayerSource）只对受支持的源置 liveDirect：
    // 直播一律允许，Twitch 往期直播（isLive=false 的 HLS 点播）因走同一批
    // CDN 域名、CLI 清单改写同样生效而允许。这里不再叠加 isLive 条件——
    // 否则录播的 liveDirect 会被吞掉，子清单/分片落回服务器代理包装，
    // CLI 线路的录播在服务器出口不通时无法播放，线路开关形同虚设。
    const liveDirect = source.liveDirect === true
    // 直链模式跳过混合内容代理分支，保持源站直传
    const targetUrl = resolveProxyUrl(
      source.url,
      source.headers,
      source.format,
      {
        noProxyFallback,
        liveDirect,
      }
    )
    assertDirectLinkReachable(targetUrl, noProxyFallback)
    console.log('[hls-engine] attach start', {
      originalUrl: source.url?.slice(0, 80),
      resolvedUrl: targetUrl?.slice(0, 80),
      format: source.format,
      noProxyFallback,
    })

    // 有 MSE 时优先 hls.js，经 ProxyLoader 拦截跨域；
    // iOS Safari 没有 MSE，才回退原生 HLS
    if (Hls.isSupported()) {
      const hls = new Hls(
        buildHlsConfig(source.isLive === true, {
          loader: createProxyLoader(
            targetUrl,
            source.headers,
            noProxyFallback,
            liveDirect
          ),
        })
      )

      // 先注册事件监听器，再调用 attachMedia
      hls.on(Hls.Events.MEDIA_ATTACHED, () => {
        console.log('[hls-engine] MEDIA_ATTACHED, calling loadSource')
        hls.loadSource(targetUrl)
      })
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        console.log('[hls-engine] MANIFEST_PARSED')
      })
      // 起播成功后的 fatal 错误不会再经过 waitForHlsReady（那时已 resolve），
      // 过去只打 console.error，用户看到的就是一块没有任何提示的黑屏
      // （服务器连不上 Twitch 的 CloudFront 分片时正是这样）。
      // 这里先做有限次自愈，仍失败再明确提示，别让用户对着黑屏猜。
      let netRecoveries = 0
      let mediaRecoveries = 0
      let notified = false
      hls.on(Hls.Events.ERROR, (_event, data) => {
        console.error('[hls-engine] hls.js error', {
          type: data.type,
          details: data.details,
          fatal: data.fatal,
          url: data.url?.slice(0, 80),
          response: data.response
            ? {
                code: data.response.code,
                text: data.response.text?.slice(0, 100),
              }
            : null,
        })
        if (!data.fatal) return
        // 分片偶尔被掐断：重新拉流通常能恢复，间隔递增避免打满上游
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRecoveries < 2) {
          netRecoveries += 1
          window.setTimeout(
            () => {
              try {
                hls.startLoad()
              } catch {
                /* ignore */
              }
            },
            800 * netRecoveries
          )
          return
        }
        // 解码层错误：hls.js 自带的恢复流程会重建 MSE 缓冲
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
          mediaRecoveries += 1
          try {
            hls.recoverMediaError()
          } catch {
            /* ignore */
          }
          return
        }
        if (!notified) {
          notified = true
          message.error(
            data.type === Hls.ErrorTypes.NETWORK_ERROR
              ? t('视频流加载失败：媒体源连接不上或响应超时，请切换线路后重试')
              : t('视频播放失败：当前浏览器无法解码该视频，请切换线路或更换浏览器')
          )
        }
      })

      hls.attachMedia(video)

      try {
        await waitForHlsReady(hls)
      } catch (err) {
        try {
          hls.destroy()
        } catch {
          /* ignore */
        }
        if (liveDirect) {
          // CLI 线路由用户显式选择，不回退中转，失败提示检查 CLI 或切回中转
          // （直播与 Twitch 录播的 CLI 线路都走这里）
          const reason = err instanceof Error ? err.message : String(err)
          throw new Error(
            `${t('CLI 连线失败：请确认本地 ZViewer CLI 正在运行，或在影片卡片切换为服务器中转')}（${reason}）`,
            { cause: err }
          )
        }
        if (noProxyFallback) {
          // 直链模式不回退中转，错误直接透出
          const reason = err instanceof Error ? err.message : String(err)
          throw new Error(
            t(
              '直链播放失败：{{reason}}。m3u8 直链源需允许浏览器跨域直连（CORS），',
              { reason }
            ) + t('不经服务器中转；请检查源站可达性与跨域配置'),
            { cause: err }
          )
        }
        throw err
      }

      return {
        cleanup: () => {
          try {
            hls.destroy()
          } catch {
            /* ignore */
          }
        },
      }
    }

    // 原生 HLS，无法拦截分片请求
    if (canPlayNativeHls(video)) {
      console.log('[hls-engine] using native HLS (Safari fallback)')
      video.src = targetUrl
      video.load()
      await waitForMetadata(video)
      return {
        cleanup: () => {
          try {
            video.pause()
          } catch {
            /* ignore */
          }
          video.removeAttribute('src')
          video.load()
        },
      }
    }

    throw new Error(t('当前浏览器不支持 HLS 播放且 hls.js 不可用'))
  },
}
