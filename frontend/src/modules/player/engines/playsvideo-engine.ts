/**
 * playsvideo 引擎：mediabunny 流式 demux → fMP4 分段 + m3u8 → hls.js 播放
 * 视频直通重封装，音频按需转 AAC；MSE 由 hls.js 托管
 * 跨域源走 /api/stream/proxy（裸 fetch 带不了防盗链头且受 CORS 限制）；
 * noProxyFallback 保持源站直传，失败不回退代理
 * 内嵌字幕由 playsvideo 提取、ZViewer 渲染；ASS 特效转 WebVTT 后退化为纯文本
 */
import { PlaysVideoEngine } from 'playsvideo'
import type { KeyframeIndex } from 'playsvideo'
import {
  fetchPlaysVideoTrackCues,
  publishPlaysVideoSubtitle,
  resetPlaysVideoSubtitles,
} from './playsvideo-subtitle-bridge'
import type {
  PlayerEngine,
  PlayerSource,
  EngineAttachResult,
  PlayerController,
  SeekResult,
} from '../types'
import { resetVideoElement, waitForMetadata } from '../utils'
import {
  buildProxyUrl,
  appendAuthToken,
  isLocalUrl,
  isRelativeUrl,
} from '../services/url-proxy'
import { assertDirectLinkReachable } from './direct-route'
import { canDecodeCodecs } from '../hdr-capability'
import { message } from '@/components/ui/message'
import { t } from '@/i18n'

/**
 * 准备超时：活动超时 45s + 绝对超时 300s
 * worker 每 3s 发 progress 心跳，任一进展事件重置活动计时；
 * 绝对超时防事件持续但永不 ready。超时后 attach 直接失败，不降级原生播放
 */
const ACTIVITY_TIMEOUT_MS = 45_000
const ABSOLUTE_TIMEOUT_MS = 300_000

/**
 * 容器原始 CodecID → 用户可读名
 * 来自 mediabunny internalCodecId：Matroska 为 A_TRUEHD，ISOBMFF 为四字符码 mlpa
 * 仅列出浏览器无法处理的常见项，其余原样展示
 */
const AUDIO_CODEC_ID_LABEL: Record<string, string> = {
  A_TRUEHD: 'Dolby TrueHD / Atmos',
  mlpa: 'Dolby TrueHD',
  A_MLP: 'MLP',
  A_ALAC: 'ALAC',
  alac: 'ALAC',
  A_WAVPACK4: 'WavPack',
  A_TAK: 'TAK',
  A_TTA1: 'TTA',
}

/**
 * endOfStream / removeSourceBuffer / duration 调用追踪，默认关闭
 * localStorage zviewer-media-debug=1 开启，与 lib/media-debug 共用
 */
let diagInstalled = false
function installMediaSourceDiagnostics(): void {
  if (diagInstalled || typeof MediaSource === 'undefined') return
  if (localStorage.getItem('zviewer-media-debug') !== '1') return
  diagInstalled = true
  const proto = MediaSource.prototype as unknown as Record<string, unknown>
  const wrap = (name: string, extra: () => unknown) => {
    const orig = proto[name] as (...a: unknown[]) => unknown
    if (typeof orig !== 'function') return
    proto[name] = function (this: MediaSource, ...args: unknown[]) {
      console.error(
        `[MS-DIAG] ${name} readyState=${this.readyState}`,
        new Error('trace'),
        extra()
      )
      return orig.apply(this, args)
    }
  }
  wrap('endOfStream', () => '')
  wrap('removeSourceBuffer', () => '')
  const origSetDuration = Object.getOwnPropertyDescriptor(
    MediaSource.prototype,
    'duration'
  )?.set
  if (origSetDuration) {
    Object.defineProperty(MediaSource.prototype, 'duration', {
      set(this: MediaSource, v: number) {
        console.error(
          `[MS-DIAG] duration=${v} readyState=${this.readyState}`,
          new Error('trace')
        )
        origSetDuration.call(this, v)
      },
      get:
        Object.getOwnPropertyDescriptor(MediaSource.prototype, 'duration')
          ?.get ?? (() => undefined),
      configurable: true,
    })
  }
}

/** 判断当前浏览器是否具备 playsvideo 引擎的运行条件（MSE + Worker） */
export function isPlaysVideoSupported(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof Worker !== 'function') return false
  if (!('MediaSource' in window)) return false
  return !!window.MediaSource?.isTypeSupported?.(
    'video/mp4; codecs="avc1.640029, mp4a.40.2"'
  )
}

/**
 * 解析 playsvideo 实际取流地址
 * mediabunny 裸 fetch 带不了防盗链头且受 CORS 限制，跨域源一律走后端代理；
 * noProxyFallback 保持源站直传，需源站允许 CORS，失败不回退代理
 * 带 headers 的源不适用该例外
 */
function resolvePlaysVideoUrl(source: PlayerSource): string {
  const url = source.url
  if (!url) return url
  // 同源 / 相对路径直接请求，仅需补 token（HTTP 环境无 auth cookie）
  if (isLocalUrl(url) || isRelativeUrl(url)) return appendAuthToken(url)
  // 挂载直链：前置校验与 direct/hls 一致，HTTPS 页面下的 http 直链直接报错
  if (source.noProxyFallback === true && !source.headers) {
    assertDirectLinkReachable(url, true)
    return url
  }
  // 跨域：走后端代理，由后端注入防盗链头并透传 Range
  return buildProxyUrl(url)
}

/**
 * 关键帧索引缓存：内存 LRU + TTL
 * 索引构建需 Range 读 Cues，大文件慢源可达数秒；同 URL 重载或切回可复用
 * worker 回传 builtKeyframeIndex 入库，下次 loadUrl 传入跳过构建
 * 页面刷新即清；TTL 10 分钟，容量 4；探测失败不缓存
 */
interface CachedKeyframeIndex {
  index: KeyframeIndex
  cachedAt: number
}

const KEYFRAME_INDEX_CACHE_MAX = 4
const KEYFRAME_INDEX_TTL_MS = 10 * 60_000
const keyframeIndexCache = new Map<string, CachedKeyframeIndex>()

function peekCachedKeyframeIndex(url: string): KeyframeIndex | null {
  const entry = keyframeIndexCache.get(url)
  if (!entry) return null
  if (Date.now() - entry.cachedAt > KEYFRAME_INDEX_TTL_MS) {
    keyframeIndexCache.delete(url)
    return null
  }
  return entry.index
}

function putCachedKeyframeIndex(url: string, index: KeyframeIndex): void {
  // Map 保持插入序：删后重插实现 LRU 触顶淘汰最旧
  keyframeIndexCache.delete(url)
  keyframeIndexCache.set(url, { index, cachedAt: Date.now() })
  while (keyframeIndexCache.size > KEYFRAME_INDEX_CACHE_MAX) {
    const oldest = keyframeIndexCache.keys().next().value
    if (oldest === undefined) break
    keyframeIndexCache.delete(oldest)
  }
}

/** playsvideo 播放控制器：每次 attach 创建新世代，切换时旧实例整体销毁 */
class PlaysVideoController implements PlayerController {
  private video: HTMLVideoElement
  private source: PlayerSource
  private engine: PlaysVideoEngine | null = null
  /** 世代计数：异步 attach 返回时据此判断是否已被新实例取代 */
  private generation = 0
  /** 字幕桥接世代：切影片后旧会话结果作废 */
  private subtitleGen = 0
  /** 已提取过的 <track>，防止 addtrack 重发导致重复处理 */
  private handledTrackEls = new WeakSet<HTMLTrackElement>()
  /**
   * 轨道序号挂载时同步分配，不按异步完成序推算
   * playsvideo 按 subtitleTracks 顺序 appendChild，完成序与轨道序无关
   */
  private subtitleOrdinals = new WeakMap<HTMLTrackElement, number>()
  private publishedSubtitleCount = 0
  private unbindSubtitles: (() => void) | null = null
  private subtitleAbort: AbortController | null = null
  /**
   * 进行中 attach 的 ready 等待 reject 句柄
   * destroy 终止 worker 后不再发 ready/error，需主动唤醒避免空等超时占满队列
   */
  private pendingReadyReject: ((err: Error) => void) | null = null
  /**
   * 本次 attach 被引擎丢弃的音轨（ReadyDetail.audioDropped）
   * codec 可识别、有 decoderConfig、在可处理白名单内才保留；
   * TrueHD/MLP/PCM 等浏览器端无解码器，静音播放并提示
   */
  private audioDropped: { codecIds: (string | null)[] } | null = null

  constructor(video: HTMLVideoElement, source: PlayerSource) {
    this.video = video
    this.source = source
  }

  get isAttached(): boolean {
    return !!this.engine && this.engine.phase === 'ready'
  }

  get isSeeking(): boolean {
    return false
  }

  async attach(startTime?: number): Promise<string> {
    if (!isPlaysVideoSupported()) {
      throw new Error(t('浏览器不支持 MSE/WebWorker，无法启用浏览器端转码'))
    }
    installMediaSourceDiagnostics()

    this.cleanup()
    resetVideoElement(this.video)

    const gen = ++this.generation
    const url = resolvePlaysVideoUrl(this.source)

    const engine = new PlaysVideoEngine(this.video, {
      // 提取字幕但不自动选中：'auto' 会启用原生渲染，与 SubtitleOverlay 重影
      embeddedSubtitlePolicy: 'off',
    })
    this.engine = engine

    // 开启新字幕会话，旧会话迟到的提取结果由桥接层丢弃
    this.subtitleGen = resetPlaysVideoSubtitles()
    this.bindSubtitleBridge()

    try {
      // 缓存 key 用 source.url：token 每次刷新都变，用最终 URL 会让重载全部 miss
      const cachedIndex = peekCachedKeyframeIndex(this.source.url)
      engine.loadUrl(
        url,
        cachedIndex ? { keyframeIndex: cachedIndex } : undefined
      )
      await this.waitReady(engine, this.source.onAttachProgress)
    } catch (err) {
      // 起播失败：终结本世代释放 worker，避免残留管线与回退引擎竞争 video
      if (this.engine === engine) {
        this.destroyEngine()
        this.generation++
      }
      // 直链模式不回退代理：CORS 失败文案泛化，补可操作指引；
      // assertDirectLinkReachable 抛出的错误已带指引，直接透传
      if (
        this.source.noProxyFallback === true &&
        !this.source.headers &&
        this.source.url &&
        !isLocalUrl(this.source.url) &&
        !isRelativeUrl(this.source.url) &&
        !(err instanceof Error && err.message.startsWith('直链播放失败'))
      ) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(
          t(
            '直链播放失败：{{reason}}。浏览器转码引擎需源站允许浏览器跨域直连（CORS），',
            { reason }
          ) +
            t(
              '不经服务器中转；请检查源站可达性与跨域配置，或关闭影片的挂载直链模式'
            ),
          { cause: err }
        )
      }
      throw err
    }

    // 世代已被取代：本次 attach 的结果作废，静默让位
    if (gen !== this.generation) {
      return ''
    }

    // 回存 worker 构建的索引；缓存命中时 worker 直接用传入索引、不回传
    const builtIndex = engine.builtKeyframeIndex
    if (builtIndex && this.source.url) {
      putCachedKeyframeIndex(this.source.url, builtIndex)
    }

    // HLS 下 video.duration 由 hls.js 填充，不可用时控制栏读 dataset.serverDuration
    if (engine.durationSec > 0) {
      this.video.dataset.serverDuration = String(engine.durationSec)
    }

    // ready 先于 startHls 触发，此时 readyState 可能为 0，赋值 currentTime 会被丢弃
    await waitForMetadata(this.video)

    // 起播后提示音轨被丢弃：画面正常但无声音
    this.notifyAudioDropped()

    const start = startTime ?? this.source.startTime ?? 0
    if (start > 0) {
      try {
        this.video.currentTime = start
      } catch {
        // seek 失败不阻断 attach：停留在 0 由上层同步逻辑纠正
      }
    }

    // 无 blob URL：playsvideo 直接接管 video.src
    return ''
  }

  /** 音轨被丢弃时提示静音播放：无可用解码器时宁可静音，也不让整片失败 */
  private notifyAudioDropped(): void {
    const dropped = this.audioDropped
    this.audioDropped = null
    if (!dropped) return
    const raw = dropped.codecIds.find((id): id is string => !!id) ?? null
    const codec = raw ? (AUDIO_CODEC_ID_LABEL[raw] ?? raw) : t('未知编码')
    console.warn(
      `[playsvideo] 音轨不可用，已降级为静音播放：${dropped.codecIds.join(', ') || 'unknown'}`
    )
    message.warning(
      t(
        '该片音轨（{{codec}}）无法在浏览器端解码，已静音播放。可切换其它音轨，或改用服务器中转 / CLI 客户端播放',
        { codec }
      ),
      { duration: 9000 }
    )
  }

  /**
   * 等待 ready / error，采用活动超时
   * 任一进展事件重置 45s 活动计时，整体超过 300s 强制失败；
   * 进展经 onProgress 透出（stage + 可选 detail），世代校验在 attach 的 await 后做
   */
  private waitReady(
    engine: PlaysVideoEngine,
    onProgress?: (stage: string, detail?: string) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let activityTimer: ReturnType<typeof setTimeout> | null = null
      let lastSegmentsDetail: string | null = null
      let workersReported = false
      const cleanup = () => {
        engine.removeEventListener('ready', onReady)
        engine.removeEventListener('error', onError)
        engine.removeEventListener('progress', onProgressEvent)
        engine.removeEventListener('playbackdecision', onDecision)
        engine.removeEventListener('workerstatechange', onWorkerActivity)
        engine.removeEventListener('segmentstatechange', onSegmentActivity)
        engine.removeEventListener('subtitle-status', onActivity)
        clearTimeout(activityTimer)
        clearTimeout(absoluteTimer)
        if (this.pendingReadyReject === onRejectExternal) {
          this.pendingReadyReject = null
        }
      }
      const fail = (err: Error) => {
        cleanup()
        reject(err)
      }
      const resetActivity = () => {
        if (activityTimer) clearTimeout(activityTimer)
        activityTimer = setTimeout(() => {
          fail(
            new Error(
              t(
                '浏览器转码引擎 {{value}}s 无进展（源站无响应或处理停滞），可尝试重载影片',
                { value: Math.round(ACTIVITY_TIMEOUT_MS / 1000) }
              )
            )
          )
        }, ACTIVITY_TIMEOUT_MS)
      }
      const onReady = (
        e: CustomEvent<{
          audioDropped?: { codecIds: (string | null)[] } | null
        }>
      ) => {
        this.audioDropped = e.detail?.audioDropped ?? null
        cleanup()
        resolve()
      }
      const onError = (e: CustomEvent<{ message?: string }>) => {
        cleanup()
        reject(new Error(e.detail?.message || t('playsvideo 引擎启动失败')))
      }
      // destroyEngine 触发的外部唤醒
      const onRejectExternal = (err: Error) => {
        cleanup()
        reject(err)
      }
      const onActivity = () => resetActivity()
      const onProgressEvent = (e: CustomEvent<{ stage?: string }>) => {
        resetActivity()
        if (e.detail?.stage) onProgress?.(e.detail.stage)
      }
      const onDecision = (
        e: CustomEvent<{
          evaluation?: { recommended?: { option?: { mode?: string } } }
        }>
      ) => {
        resetActivity()
        const mode = e.detail?.evaluation?.recommended?.option?.mode
        onProgress?.('decision', typeof mode === 'string' ? mode : undefined)
      }
      const onWorkerActivity = () => {
        resetActivity()
        // worker 状态事件高频（每个 job 更新一次），仅首次透出启动信号
        if (!workersReported) {
          workersReported = true
          onProgress?.('workers')
        }
      }
      const onSegmentActivity = (
        e: CustomEvent<{ segments?: { phase: string }[] }>
      ) => {
        resetActivity()
        const segs = e.detail?.segments
        if (!segs?.length) return
        const done = segs.filter((s) =>
          ['ready', 'delivered', 'cache-hit'].includes(s.phase)
        ).length
        const detail = `${done}/${segs.length}`
        if (detail !== lastSegmentsDetail) {
          lastSegmentsDetail = detail
          onProgress?.('segments', detail)
        }
      }
      const absoluteTimer = setTimeout(() => {
        fail(
          new Error(
            t('浏览器转码引擎准备超时（{{value}} 分钟），可尝试重载影片', {
              value: Math.round(ABSOLUTE_TIMEOUT_MS / 60_000),
            })
          )
        )
      }, ABSOLUTE_TIMEOUT_MS)

      resetActivity()
      this.pendingReadyReject = onRejectExternal
      engine.addEventListener('ready', onReady)
      engine.addEventListener('error', onError)
      engine.addEventListener('progress', onProgressEvent)
      engine.addEventListener('playbackdecision', onDecision)
      engine.addEventListener('workerstatechange', onWorkerActivity)
      engine.addEventListener('segmentstatechange', onSegmentActivity)
      engine.addEventListener('subtitle-status', onActivity)
    })
  }

  /** seek：HLS 由 hls.js 托管，直接设 currentTime 即可，无需手动清理 SourceBuffer */
  async seekTo(targetTime: number): Promise<SeekResult> {
    if (!this.engine || this.engine.phase !== 'ready') {
      return { success: false, needReload: true, message: t('未挂载') }
    }
    try {
      this.video.currentTime = targetTime
      return { success: true }
    } catch (err) {
      return {
        success: false,
        needReload: true,
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * 监听 playsvideo 挂载的原生字幕轨并交给 ZViewer 渲染
   * 每提取完一条轨就 appendChild(track)；提取异步滞后，走事件而非轮询
   */
  private bindSubtitleBridge(): void {
    const video = this.video
    const gen = this.subtitleGen

    // 用 MutationObserver 监听 appendChild：addtrack 触发时机依赖浏览器
    // TextTrackList 实现，漏触发会静默丢失全部内嵌字幕
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node instanceof HTMLTrackElement) {
            // 挂载时同步分配轨道序号
            const ordinal = this.publishedSubtitleCount++
            this.subtitleOrdinals.set(node, ordinal)
            void this.extractSubtitleTrack(node, gen)
          }
        }
      }
    })
    observer.observe(video, { childList: true })

    // 补扫绑定前已存在的轨道（引擎复用场景）
    for (const el of video.querySelectorAll('track')) {
      void this.extractSubtitleTrack(el, gen)
    }

    this.unbindSubtitles = () => observer.disconnect()
  }

  /** 取回单条轨道的 WebVTT 内容并发布给字幕桥接层。 */
  private async extractSubtitleTrack(
    element: HTMLTrackElement,
    gen: number
  ): Promise<void> {
    if (this.handledTrackEls.has(element)) return
    this.handledTrackEls.add(element)

    const abort = this.subtitleAbort ?? new AbortController()
    this.subtitleAbort = abort

    const label = element.label || t('未命名轨道')
    const cues = await fetchPlaysVideoTrackCues(element, abort.signal)
    console.info(
      `[playsvideo-subtitles] 轨道「${label}」取回 ${cues.length} 条 cue`
    )
    if (cues.length === 0) return

    // 挂载时已分配序号；补扫路径无记录，按完成序补分配
    const ordinal =
      this.subtitleOrdinals.get(element) ?? this.publishedSubtitleCount++
    const info = this.engine?.subtitleTracks?.[ordinal]

    publishPlaysVideoSubtitle(gen, {
      index: ordinal,
      label: element.label || t('轨道 {{value}}', { value: ordinal + 1 }),
      language: element.srclang || info?.language || null,
      codec: info?.codec ?? 'unknown',
      cues,
    })
    console.info(`[playsvideo-subtitles] 轨道「${label}」已发布（世代 ${gen}）`)
  }

  private destroyEngine(): void {
    try {
      this.engine?.destroy()
    } catch {
      /* ignore */
    }
    this.engine = null
    // destroy 后不会再有 ready/error，主动唤醒进行中的 waitReady 避免空等假超时
    const rejectPending = this.pendingReadyReject
    this.pendingReadyReject = null
    rejectPending?.(
      new Error(t('PLAYSVIDEO_ATTACH_CANCELLED: 引擎已被新加载销毁'))
    )
  }

  cleanup(): void {
    // 先停字幕再毁引擎：避免 destroy 移除 <track> 时触发无意义的提取
    this.unbindSubtitles?.()
    this.unbindSubtitles = null
    this.subtitleAbort?.abort()
    this.subtitleAbort = null
    this.publishedSubtitleCount = 0
    this.audioDropped = null
    // 递增桥接世代：切到 direct 引擎不走 attach，旧会话字幕会串到新轨道
    resetPlaysVideoSubtitles()
    this.destroyEngine()
    this.generation++
    delete this.video.dataset.serverDuration
  }
}

export const playsVideoEngine: PlayerEngine = {
  type: 'playsvideo',

  async attach(
    video: HTMLVideoElement,
    source: PlayerSource
  ): Promise<EngineAttachResult> {
    // 重封装只切容器，源编码必须由 MSE 直接支持；HEVC Main10 无硬解时 append 失败
    if (!canDecodeCodecs(source.videoCodec)) {
      throw new Error(
        t(
          '当前设备无法解码该视频编码（{{videoCodec}}），请更换播放设备或转码后再试',
          { videoCodec: source.videoCodec }
        )
      )
    }
    const controller = new PlaysVideoController(video, source)
    try {
      await controller.attach(source.startTime ?? 0)
    } catch (err) {
      // attach 半途失败：终结半挂载实例，避免残留 worker 与回退引擎竞争
      controller.cleanup()
      throw err
    }
    return {
      cleanup: () => controller.cleanup(),
      player: controller,
    }
  },
}
