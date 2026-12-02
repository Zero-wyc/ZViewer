/** Video.js 10 DASH 引擎：自研 MPD 构建，dash.js 负责执行与状态层 */
import { DashAdapter } from '@videojs/dash-video'
import type {
  PlayerEngine,
  PlayerSource,
  EngineAttachResult,
  PlayerController,
  SeekResult,
} from '../types'
import { videoFeatures } from '@videojs/core/dom'
import { combine, createStore } from '@videojs/store'
import { waitForMetadata } from '../utils'
import { resolveProxyUrl, isCliProxyUrl } from '../services/url-proxy'
import { canDecodeCodecs } from '../hdr-capability'
import {
  generateMpd,
  parseInitFromBlob,
  preloadInitSegment,
} from './dash/mpd-builder'
import { t } from '@/i18n'

/** dash.js MediaPlayerClass（dash.js 5.2.0，经 DashAdapter.engine 类型推导） */
type DashEngineInstance = DashAdapter['engine']

/** dash.js 错误事件记录（用于 seek 失败诊断） */
interface DashErrorRecord {
  code?: string
  message?: string
}

/** 引擎 attach 与控制器共享的运行时上下文 */
interface DashEngineContext {
  video: HTMLVideoElement
  adapter: DashAdapter
  engine: DashEngineInstance
  /** MPD blob URL（引擎 cleanup 与调用方切换时都会 revoke，幂等） */
  mpdBlobUrl: string
  /** 缓冲模式：video/audio 的 blob URL，cleanup 时统一 revoke */
  mediaBlobUrls: string[]
  attachAbort: AbortController | null
  lastDashError: DashErrorRecord | null
  disposed: boolean
  attached: boolean
  seeking: boolean
}

/** DASH 控制器：attach 仅返回 MPD URL，实际职责为 seekTo/cleanup */
class EngineDashController implements PlayerController {
  private readonly ctx: DashEngineContext

  constructor(ctx: DashEngineContext) {
    this.ctx = ctx
  }

  get isAttached(): boolean {
    return this.ctx.attached
  }

  get isSeeking(): boolean {
    return this.ctx.seeking
  }

  async attach(): Promise<string> {
    // attach 已在引擎层完成，这里只返回 MPD URL 满足接口
    return this.ctx.mpdBlobUrl
  }

  /**
   * seek 到目标时间：设 currentTime 后 dash.js 自动重下目标 segment，无需手动清 SourceBuffer
   * 等 seeked 再返回，避免 seek-service 的 isReloadingRef 过早释放触发循环 seek
   */
  async seekTo(targetTime: number): Promise<SeekResult> {
    const { video } = this.ctx
    if (!this.ctx.attached) {
      return { success: false, message: t('DASH 引擎未 attach') }
    }
    // seek 未完成时拒绝新请求：并发 waitForSeeked 会被同一 seeked 事件提前 resolve
    if (this.ctx.seeking) {
      return { success: false, busy: true, message: t('DASH 引擎正在 seek') }
    }

    this.ctx.seeking = true
    this.ctx.lastDashError = null

    try {
      for (let i = 0; i < video.buffered.length; i++) {
        if (
          targetTime >= video.buffered.start(i) &&
          targetTime <= video.buffered.end(i)
        ) {
          video.currentTime = targetTime
          return { success: true }
        }
      }

      video.currentTime = targetTime
      await this.waitForSeeked(targetTime)

      return { success: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : t('seek 失败')
      const videoErr = video.error
      const buffered =
        video.buffered.length > 0
          ? `${video.buffered.start(0).toFixed(1)}-${video.buffered.end(video.buffered.length - 1).toFixed(1)}`
          : t('空')
      const dashErr = this.ctx.lastDashError
      console.error(
        `[videojs10-dash-engine] seek 到 ${targetTime.toFixed(1)}s 失败: ${message}\n` +
          `  video.error: ${videoErr ? `code=${videoErr.code} ${videoErr.message}` : '无'}\n` +
          `  dash.js 错误: ${dashErr ? `${dashErr.code || ''} ${dashErr.message || ''}` : '无'}\n` +
          `  缓冲范围: ${buffered}\n` +
          `  readyState: ${video.readyState}\n` +
          `  networkState: ${video.networkState}`
      )
      // seek 超时或 video.error 视为不可恢复错误，需要上层 forceReload
      return { success: false, message, needReload: true }
    } finally {
      this.ctx.seeking = false
    }
  }

  /** 清理所有资源：销毁 DashAdapter（含 dash.js 实例）+ revoke 所有 Blob URL */
  cleanup(): void {
    const { ctx } = this
    if (ctx.disposed) return
    ctx.disposed = true
    ctx.attached = false
    // 取消 attach 进行中的网络请求（init segment 预读 / sidx 扫描）
    ctx.attachAbort?.abort()
    ctx.attachAbort = null
    try {
      ctx.adapter.destroy()
    } catch {
      /* ignore */
    }
    // revoke MPD 与缓冲模式的媒体 blob URL（重复 revoke 幂等无害）
    for (const url of [ctx.mpdBlobUrl, ...ctx.mediaBlobUrls]) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        /* ignore */
      }
    }
  }

  /** 等待 video seeked 事件（dash.js 完成目标位置数据下载与 append） */
  private waitForSeeked(targetTime: number): Promise<void> {
    const video = this.ctx.video
    const SEEK_TIMEOUT_MS = 30000
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        video.removeEventListener('seeked', onSeeked)
        video.removeEventListener('error', onError)
        reject(
          new Error(
            t('dash.js seek 到 {{value}}s 超时', {
              value: targetTime.toFixed(1),
            })
          )
        )
      }, SEEK_TIMEOUT_MS)

      const onSeeked = () => {
        clearTimeout(timeout)
        video.removeEventListener('seeked', onSeeked)
        video.removeEventListener('error', onError)
        resolve()
      }

      const onError = () => {
        clearTimeout(timeout)
        video.removeEventListener('seeked', onSeeked)
        video.removeEventListener('error', onError)
        const err = video.error
        reject(
          new Error(
            t('dash.js seek 期间发生错误: {{value}}', {
              value: err ? `code=${err.code} ${err.message}` : t('未知错误'),
            })
          )
        )
      }

      video.addEventListener('seeked', onSeeked, { once: true })
      video.addEventListener('error', onError, { once: true })
    })
  }
}

export const videojs10DashEngine: PlayerEngine = {
  type: 'videojs10-dash',

  async attach(
    video: HTMLVideoElement,
    source: PlayerSource
  ): Promise<EngineAttachResult> {
    const audioUrl = source.audioUrl || ''

    // DASH 源的 sourceUrl 是 m4s 片段，双轨合并必须有 audioUrl
    if (!audioUrl) {
      throw new Error(t('DASH 源缺少 audioUrl，无法播放'))
    }

    // HDR（HEVC Main10）/ AV1 在部分设备的 MSE 上无法解码，起播前先校验
    if (!canDecodeCodecs(source.videoCodec)) {
      throw new Error(
        t(
          '当前设备无法解码该视频编码（{{videoCodec}}），请切换更低清晰度或更换支持硬解的设备',
          { videoCodec: source.videoCodec }
        )
      )
    }

    const isBufferMode = !!(source.videoBlob && source.audioBlob)
    // attach 期间网络请求（init segment 预读 / sidx 二次扫描）的统一取消器
    const attachAbort = new AbortController()

    const initInfo = isBufferMode
      ? // 缓冲模式：从本地 Blob slice 读取头部，零网络请求
        await parseInitFromBlob(source.videoBlob, source.duration)
      : // 流模式：通过服务器代理预下载头部
        await preloadInitSegment(source.url, {
          duration: source.duration,
          signal: attachAbort.signal,
        })

    // 缓冲模式用本地 blob URL；流模式走代理（防盗链、无 CORS）
    const mediaBlobUrls: string[] = []
    let videoBaseUrl: string
    let audioBaseUrl: string
    if (isBufferMode) {
      videoBaseUrl = URL.createObjectURL(source.videoBlob)
      audioBaseUrl = URL.createObjectURL(source.audioBlob)
      mediaBlobUrls.push(videoBaseUrl, audioBaseUrl)
    } else {
      videoBaseUrl = resolveProxyUrl(source.url, undefined, 'dash')
      audioBaseUrl = resolveProxyUrl(audioUrl, undefined, 'dash')
    }

    // dash.js 5.2.0 用 manifest URL 作 base 解析相对 BaseURL，blob: 下解析失败会卡在 get init request
    // MPD 内 BaseURL 必须绝对化；绝对 URL 经 new URL 原样透传，幂等
    const absolutizeBaseUrl = (url: string): string => {
      try {
        return new URL(url, window.location.href).href
      } catch {
        return url
      }
    }
    videoBaseUrl = absolutizeBaseUrl(videoBaseUrl)
    audioBaseUrl = absolutizeBaseUrl(audioBaseUrl)

    const mpd = generateMpd({
      videoUrl: videoBaseUrl,
      audioUrl: audioBaseUrl,
      videoCodec: source.videoCodec,
      audioCodec: source.audioCodec,
      duration: source.duration,
      initInfo,
    })
    const mpdBlobUrl = URL.createObjectURL(
      new Blob([mpd], { type: 'application/dash+xml' })
    )

    const adapter = new DashAdapter()
    adapter.attach(video) // 内部：HTMLVideoAdapter.attach(video) + engine.attachView(video)
    const engine = adapter.engine

    // B站 DASH 只有一个 Representation，禁用 ABR；fastSwitch 用于 seek 后快速恢复
    // 缓冲模式缓冲整段视频，dash.js 从 Blob 读全部数据
    const bufferAhead = isBufferMode
      ? Math.max(source.duration ?? 600, 600)
      : 30
    engine.updateSettings({
      streaming: {
        buffer: {
          fastSwitchEnabled: true,
          bufferTimeAtTopQuality: bufferAhead,
          bufferTimeAtTopQualityLongForm: bufferAhead,
          bufferToKeep: bufferAhead,
          bufferPruningInterval: 60,
        },
        gaps: {
          enableSeekFix: true,
        },
        abr: {
          autoSwitchBitrate: { video: false, audio: false },
        },
      },
      debug: {
        logLevel: 3, // LOG_LEVEL_WARNING
      },
    })

    // 代理接口要求登录态，媒体段需带凭证；CLI 代理跨域且无 Cookie，带凭证会触发 CORS 冲突
    // MPD 是本地 blob，不带凭证；同源代理恒带 cookie，token 已在 URL 查询参数中
    const useCredentials = !isCliProxyUrl(source.url)
    engine.setXHRWithCredentialsForType('MPD', false)
    engine.setXHRWithCredentialsForType('MediaSegment', useCredentials)
    engine.setXHRWithCredentialsForType('InitializationSegment', useCredentials)
    engine.setXHRWithCredentialsForType('XLink', useCredentials)
    engine.setXHRWithCredentialsForType('mtime', useCredentials)

    const ctx: DashEngineContext = {
      video,
      adapter,
      engine,
      mpdBlobUrl,
      mediaBlobUrls,
      attachAbort,
      lastDashError: null,
      disposed: false,
      attached: false,
      seeking: false,
    }
    const controller = new EngineDashController(ctx)

    // dash.js 5.x 的 ERROR 事件 type 即 'error'，用于 seek 失败诊断
    engine.on(
      'error',
      (event: { error?: { code?: string; message?: string } }) => {
        ctx.lastDashError = {
          code: event.error?.code,
          message: event.error?.message,
        }
        console.warn(
          '[videojs10-dash-engine] dash.js ERROR 事件:',
          event.error ?? event
        )
      }
    )

    // startTime 走 dash.js 原生参数，直接从目标时间加载
    const startTime =
      source.startTime && source.startTime > 0 ? source.startTime : undefined
    engine.attachSource(mpdBlobUrl, startTime)

    // 等待 metadata 加载（video.readyState >= 1），失败统一清理后抛错
    try {
      await waitForMetadata(video)
    } catch (err) {
      controller.cleanup()
      throw new Error(t('dash.js 加载 DASH 源失败'), { cause: err })
    }
    ctx.attached = true
    ctx.attachAbort = null

    // DashAdapter 即 media，播放状态经 video 事件单向流入 v10 store
    const store = createStore()(combine(...videoFeatures))
    store.attach({ media: adapter, container: null })

    console.info(
      '[videojs10-dash-engine] store attached:',
      'paused =',
      store.state.paused,
      ', duration =',
      store.state.duration
    )
    // 调试入口:控制台可直接观察 v10 状态机(window.__vjs10DashStore.$state())
    ;(window as unknown as Record<string, unknown>).__vjs10DashStore = store

    return {
      blobUrl: mpdBlobUrl,
      player: controller,
      cleanup: () => {
        controller.cleanup()
        try {
          store.destroy()
        } catch {
          /* ignore */
        }
        delete (window as unknown as Record<string, unknown>).__vjs10DashStore
      },
    }
  },
}
