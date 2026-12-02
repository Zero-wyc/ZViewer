/**
 * Direct 引擎：video.src 直接播放原生支持的格式（mp4/webm/mov/mkv）
 *
 * 不经 MSE / hls.js / flv.js。Chrome 91+ 原生支持 MKV 容器（H.264/AAC）。
 * 代理策略由 url-proxy.ts 决定：B站 DASH m4s 与带防盗链 headers 的源走服务器代理，
 * 其余直连；直连失败（防盗链 / CORS / 403）自动回退代理，noProxyFallback 模式不回退。
 * attach 在 metadata 就绪后 resolve；等待带超时，否则网络挂起会卡住上层串行队列。
 * 转码流（fragmented MP4）的 duration 可能为 Infinity，此时才对最终 URL 补发 HEAD，
 * 结果写入 video.dataset.serverDuration。
 */
import type { PlayerEngine, PlayerSource, EngineAttachResult } from '../types'
import { resetVideoElement } from '../utils'
import { buildProxyUrl } from '../services/url-proxy'
import {
  probeContentDuration,
  resolveDirectLoadPlan,
  waitForMetadataOrError,
  normalizeMkvTimeoutError,
} from './direct-route'
import { t } from '@/i18n'

export const directEngine: PlayerEngine = {
  type: 'direct',

  async attach(
    video: HTMLVideoElement,
    source: PlayerSource
  ): Promise<EngineAttachResult> {
    resetVideoElement(video)
    const plan = resolveDirectLoadPlan(source)
    const targetUrl = plan.targetUrl

    const loadOnce = async (url: string): Promise<void> => {
      video.src = url
      video.load()
      await waitForMetadataOrError(video)
    }

    try {
      await loadOnce(targetUrl)
    } catch (err) {
      // MKV 原生直连超时多半是编码不被支持，不再降级
      const mkvErr = normalizeMkvTimeoutError(err, source)
      if (mkvErr) {
        throw mkvErr
      }
      if (plan.httpDowngradeUrl) {
        console.warn(
          '[direct-engine] https 直链加载失败（疑为失效的协议升级：源站 TLS 已移除），降级 http 直链重试:',
          err
        )
        resetVideoElement(video)
        try {
          await loadOnce(plan.httpDowngradeUrl)
          return {
            cleanup: () => {
              delete video.dataset.serverDuration
            },
          }
        } catch (downgradeErr) {
          throw new Error(
            t(
              '直链播放失败：{{value}}。https/http 直链均加载失败，请检查源站可达性，或重新保存挂载后重新添加影片',
              {
                value:
                  downgradeErr instanceof Error
                    ? downgradeErr.message
                    : String(downgradeErr),
              }
            ),
            { cause: downgradeErr }
          )
        }
      }
      if (!plan.fallback) {
        if (source.noProxyFallback === true) {
          console.warn(
            '[direct-engine] 直链模式：直连失败，不回退服务器代理:',
            err
          )
        }
        throw err
      }
      console.warn('[direct-engine] 直连失败，回退到服务器代理:', err)
      resetVideoElement(video)
      try {
        await loadOnce(buildProxyUrl(source.url))
      } catch (proxyErr) {
        // cause 只挂代理错误，直连错误已在上文 warn
        throw new Error(
          t('直连失败且回退代理仍失败：{{value}}', {
            value:
              proxyErr instanceof Error ? proxyErr.message : String(proxyErr),
          }),
          { cause: proxyErr }
        )
      }
    }

    // 仅在原生时长不可用（转码流为 Infinity）时对最终 URL 补发 HEAD
    if (!Number.isFinite(video.duration) || video.duration === Infinity) {
      await probeContentDuration(video.src, video)
    }

    return {
      cleanup: () => {
        delete video.dataset.serverDuration
      },
    }
  },
}
