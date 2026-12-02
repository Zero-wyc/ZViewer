/**
 * Video.js 10 引擎：直链模式，执行与控制交给 v10
 *
 * 链接获取复用 direct-route.ts：URL 代理决策、token 附加、前置校验、http 降级、
 * 回退代理、X-Content-Duration 探测，与 direct 引擎一致。
 * 加载、播放、跳转、缓冲经 HTMLVideoAdapter 的 media capabilities 驱动，引擎不直接
 * 操作 video 元素（resetVideoElement 与事件桥接除外）；videoFeatures 建 headless
 * store 镜像状态，控件 UI 仍为 ArtPlayer / PlayerControlBar。
 * localStorage['zviewer-vjs10-engine'] === '0' 时 selectEngine 回落 direct 引擎。
 */
import type {
  PlayerEngine,
  PlayerSource,
  EngineAttachResult,
  PlayerController,
  SeekResult,
} from '../types'
import { resetVideoElement } from '../utils'
import { buildProxyUrl } from '../services/url-proxy'
import {
  probeContentDuration,
  resolveDirectLoadPlan,
  waitForMetadataOrError,
  normalizeMkvTimeoutError,
} from './direct-route'
import { HTMLVideoAdapter } from '@videojs/media/dom'
import { videoFeatures } from '@videojs/core/dom'
import { combine, createStore } from '@videojs/store'
import { t } from '@/i18n'

/**
 * 引擎级跳转控制器：seek 走 v10 media 的 currentTime
 *
 * 直链是原生渐进式下载，浏览器跨 unbuffered 区会自动发 Range 请求，
 * needReload 恒为 false。
 */
function createV10PlayerController(
  media: HTMLVideoAdapter,
  isDisposed: () => boolean
): PlayerController {
  return {
    // 接口按 DASH blob URL 设计，v10 无 blob，返回已加载地址
    attach: async () => media.currentSrc || '',
    seekTo: async (targetTime: number): Promise<SeekResult> => {
      if (isDisposed()) {
        return { success: false, message: t('引擎已清理') }
      }
      try {
        media.currentTime = targetTime
        return { success: true }
      } catch (err) {
        return {
          success: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
    // 清理由引擎 cleanup 负责（store.destroy + media.detach）
    cleanup: () => {},
    get isAttached() {
      return !isDisposed()
    },
    get isSeeking() {
      return !isDisposed() && !!media.seeking
    },
  }
}

export const videojs10Engine: PlayerEngine = {
  type: 'videojs10',

  async attach(
    video: HTMLVideoElement,
    source: PlayerSource
  ): Promise<EngineAttachResult> {
    const plan = resolveDirectLoadPlan(source)

    // HTMLVideoAdapter 桥接现有元素，加载 / 播放 / 跳转 / 缓冲经 media capabilities
    const media = new HTMLVideoAdapter()
    media.attach(video)

    let disposed = false

    // 经 media 等待 metadata，adapter 将 loadedmetadata / error 从 video 转发
    const loadWithV10 = async (url: string): Promise<void> => {
      media.src = url
      media.load()
      await waitForMetadataOrError(media)
    }

    try {
      resetVideoElement(video)
      try {
        await loadWithV10(plan.targetUrl)
      } catch (err) {
        // MKV 原生直连超时多半是编码不被支持，不再降级
        const mkvErr = normalizeMkvTimeoutError(err, source)
        if (mkvErr) {
          throw mkvErr
        }
        if (plan.httpDowngradeUrl) {
          console.warn(
            '[videojs10-engine] https 直链加载失败(疑为失效的协议升级:源站 TLS 已移除),降级 http 直链重试:',
            err
          )
          resetVideoElement(video)
          await loadWithV10(plan.httpDowngradeUrl)
        } else if (!plan.fallback) {
          if (source.noProxyFallback === true) {
            console.warn(
              '[videojs10-engine] 直链模式:直连失败,不回退服务器代理:',
              err
            )
          }
          throw err
        } else {
          console.warn('[videojs10-engine] 直连失败,回退到服务器代理:', err)
          resetVideoElement(video)
          await loadWithV10(buildProxyUrl(source.url))
        }
      }
    } catch (err) {
      // 释放 media 桥接，错误上抛
      disposed = true
      try {
        media.detach()
      } catch {
        /* ignore */
      }
      throw err
    }

    // 转码流 duration 为 Infinity 时补发 HEAD
    if (!Number.isFinite(media.duration) || media.duration === Infinity) {
      await probeContentDuration(media.currentSrc || video.src, video)
    }

    // videoFeatures 建 headless store，只镜像 media 状态，控制指令由 capabilities 承担
    const store = createStore()(combine(...videoFeatures))
    store.attach({ media, container: null })

    console.info(
      '[videojs10-engine] store attached:',
      'paused =',
      store.state.paused,
      ', duration =',
      store.state.duration
    )
    // 调试入口：控制台可观察 v10 状态机
    ;(window as unknown as Record<string, unknown>).__vjs10Store = store

    return {
      player: createV10PlayerController(media, () => disposed),
      cleanup: () => {
        disposed = true
        delete video.dataset.serverDuration
        try {
          store.destroy()
        } catch {
          /* 重复 cleanup 忽略 */
        }
        try {
          media.detach()
        } catch {
          /* 同上 */
        }
        delete (window as unknown as Record<string, unknown>).__vjs10Store
      },
    }
  },
}
