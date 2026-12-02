/**
 * FLV 引擎：flv.js 把 FLV 流挂到 <video>
 *
 * VOD（默认）在 metadata 就绪后 resolve；直播（source.isLive）另带延迟追赶与
 * SourceBuffer 清理，停流或网络错误按指数退避重连，状态经 source.flvRuntimeEvents
 * 上报给 UI。屏幕共享 FlvPlayer 与本引擎共用同一条拉流路径。
 * liveDirect 的 URL 已由上游包成 127.0.0.1:9333/proxy?url=...&ref=live，媒体流
 * 由本机 CLI 直连 CDN；连续失败即判失败，提示检查 CLI 或切回中转。
 * cleanup 依次 pause → unload → detach → destroy。
 */
import flvjs from 'flv.js'
import type {
  PlayerEngine,
  PlayerSource,
  EngineAttachResult,
  FlvRuntimeEvents,
} from '../types'
import { resetVideoElement, waitForMetadata } from '../utils'
import { resolveProxyUrl } from '../services/url-proxy'
import { t } from '@/i18n'

/** 退避序列用尽后改为固定间隔重试，直到播放器卸载 */
const LIVE_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000]
const LIVE_RETRY_INTERVAL_MS = 10000
/**
 * 直播 CLI 线路连续 ERROR 达到此数即判失败
 *
 * CLI 未启动是确定性失败，继续重连只会一直黑屏
 */
const LIVE_DIRECT_FAIL_LIMIT = 2

/**
 * 直播延迟追帧：缓冲延迟超过此值才追
 *
 * 追帧会前跳播放位置并短暂打断解码，阈值放高，只在延迟明显累积时出手
 */
const LIVE_LATENCY_CHASE_MAX_S = 8
/** 追帧目标缓冲深度，秒；留出抗抖动余量 */
const LIVE_LATENCY_CHASE_TARGET_S = 5
/** 两次追帧的最小间隔 */
const LIVE_LATENCY_CHASE_COOLDOWN_MS = 10_000
/** 刚卡顿过后暂不追帧，等缓冲稳定 */
const LIVE_LATENCY_STALL_GUARD_MS = 8_000

/** 直播模式 flv.js 配置 */
function buildLiveConfig(): Record<string, unknown> {
  return {
    enableWorker: false,
    enableStashBuffer: true,
    stashInitialSize: 256,
    // 自动清理已播 SourceBuffer
    autoCleanupSourceBuffer: true,
    autoCleanupMaxBackwardDuration: 8,
    autoCleanupMinBackwardDuration: 4,
    // liveBufferLatencyChasing / MaxLatency / TargetLatency 只存在于 flv.js master，
    // 1.6.2 里没有这几个键，传了是静默 no-op；追帧由 attachLiveHandlers 自己实现
  }
}

export const flvEngine: PlayerEngine = {
  type: 'flv',

  async attach(
    video: HTMLVideoElement,
    source: PlayerSource
  ): Promise<EngineAttachResult> {
    if (!flvjs.isSupported()) {
      throw new Error(t('当前浏览器不支持 FLV 播放且 flv.js 不可用'))
    }

    resetVideoElement(video)

    const isLive = source.isLive === true
    // 直播线路=CLI：URL 已是本机 CLI 代理，没有代理备选
    const liveDirect = isLive && source.liveDirect === true
    const targetUrl = resolveProxyUrl(
      source.url,
      source.headers,
      source.format,
      { liveDirect }
    )

    const player = flvjs.createPlayer(
      {
        type: 'flv',
        url: targetUrl,
        isLive,
        cors: true,
      },
      isLive ? buildLiveConfig() : { enableWorker: false, lazyLoad: false }
    )

    let destroyed = false
    let disposeLive: (() => void) | null = null
    // CLI 线路判失败时立即 reject，不必干等 metadata 的 30s 超时
    let rejectAttach: ((err: Error) => void) | null = null
    const fatalAttach = new Promise<never>((_, reject) => {
      rejectAttach = reject
    })
    if (isLive) {
      disposeLive = attachLiveHandlers(
        video,
        player,
        source.flvRuntimeEvents ?? {},
        {
          liveDirect,
          onFatal: (message) => rejectAttach?.(new Error(message)),
        }
      )
    }

    const destroy = () => {
      if (destroyed) return
      destroyed = true
      disposeLive?.()
      disposeLive = null
      try {
        player.pause()
        player.unload()
        player.detachMediaElement()
        player.destroy()
      } catch {
        /* ignore */
      }
    }

    player.attachMediaElement(video)
    player.load()

    try {
      await Promise.race([waitForMetadata(video), fatalAttach])
    } catch (err) {
      destroy()
      // 直播 CLI 线路连不上本机代理，CLI 语义不允许改走服务器代理
      if (liveDirect) {
        const reason = err instanceof Error ? err.message : String(err)
        const hint = t(
          '直播连线失败：请确认本地 ZViewer CLI 正在运行，或在影片卡片切换为服务器中转'
        )
        throw reason.includes(hint)
          ? err
          : new Error(`${hint}（${reason}）`, { cause: err })
      }
      throw err
    }

    return { cleanup: destroy }
  },
}

/**
 * 直播模式事件接线：flv.js 事件 → FlvRuntimeEvents 出口 + 内部重连
 *
 * ERROR / LOADING_COMPLETE 按指数退避重连；CLI 线路连续 ERROR 达阈值判失败，
 * 不换代理地址；MEDIA_INFO / loadedmetadata 复位重连计数并通知就绪；
 * STATISTICS_INFO 原样转发网络层统计，fps 由消费方计算。
 *
 * @returns 清理函数，移除 video 监听与定时器
 */
function attachLiveHandlers(
  video: HTMLVideoElement,
  player: flvjs.Player,
  events: FlvRuntimeEvents,
  options: {
    liveDirect: boolean
    /** CLI 线路判定失败，让 attach 立即 reject */
    onFatal?: (message: string) => void
  }
): () => void {
  let retryCount = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  // 最近一次卡顿与追帧的时间
  let lastStallAt = 0
  let lastChaseAt = 0
  let chaseTimer: ReturnType<typeof setInterval> | null = null

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const scheduleRetry = (errorType: string, errorDetail: string) => {
    if (disposed || retryTimer !== null) return

    // CLI 线路网络错误连续达阈值即判失败；主播下播（LOADING_COMPLETE）继续等推流
    if (
      options.liveDirect &&
      errorType !== 'stream' &&
      retryCount >= LIVE_DIRECT_FAIL_LIMIT
    ) {
      console.warn('[flv-engine] 直播 CLI 线路连接失败，停止重连（不自动中转）')
      disposed = true
      clearRetryTimer()
      const hint = t(
        '直播连线失败：请确认本地 ZViewer CLI 正在运行，或在影片卡片切换为服务器中转'
      )
      events.onExhausted?.(hint)
      options.onFatal?.(hint)
      return
    }

    const delay = LIVE_RETRY_DELAYS_MS[retryCount] ?? LIVE_RETRY_INTERVAL_MS
    retryCount += 1
    console.log(
      `[flv-engine] live stream error (${errorType}/${errorDetail}), retry ${retryCount} in ${delay}ms`
    )
    events.onRetrying?.(retryCount, Number.POSITIVE_INFINITY)
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (disposed) return
      try {
        player.unload()
        player.load()
        const ret = player.play()
        if (ret && typeof ret.catch === 'function') ret.catch(() => {})
      } catch {
        scheduleRetry('reconnect', 'failed')
      }
    }, delay)
  }
  player.on(flvjs.Events.ERROR, scheduleRetry)

  const handleReady = () => {
    if (disposed) return
    clearRetryTimer()
    retryCount = 0
    events.onReady?.()
  }
  player.on(flvjs.Events.MEDIA_INFO, handleReady)
  video.addEventListener('loadedmetadata', handleReady)

  player.on(flvjs.Events.STATISTICS_INFO, (info: Record<string, unknown>) => {
    if (disposed) return
    events.onStatistics?.({
      speed: (info.speed as number) ?? 0,
      decodedFrames: (info.decodedFrames as number) ?? 0,
      droppedFrames: (info.droppedFrames as number) ?? 0,
    })
  })

  player.on(flvjs.Events.LOADING_COMPLETE, () => {
    if (disposed) return
    console.warn('[flv-engine] live loading complete (stream ended)')
    events.onStreamEnd?.()
    scheduleRetry('stream', 'ended')
  })

  // 网络抖动后播放位置会永久落后：卡顿时 currentTime 冻结而缓冲继续增长
  // 追帧即前跳，会打断解码，所以设阈值、目标、冷却与卡顿保护
  const onVideoWaiting = () => {
    lastStallAt = performance.now()
  }
  video.addEventListener('waiting', onVideoWaiting)
  chaseTimer = setInterval(() => {
    if (disposed || video.paused || video.readyState < 3) return
    if (!video.buffered.length) return
    const now = performance.now()
    if (now - lastChaseAt < LIVE_LATENCY_CHASE_COOLDOWN_MS) return
    if (now - lastStallAt < LIVE_LATENCY_STALL_GUARD_MS) return
    const latency =
      video.buffered.end(video.buffered.length - 1) - video.currentTime
    if (latency <= LIVE_LATENCY_CHASE_MAX_S) return
    const target =
      video.buffered.end(video.buffered.length - 1) -
      LIVE_LATENCY_CHASE_TARGET_S
    if (target <= video.currentTime) return
    lastChaseAt = now
    console.log(
      `[flv-engine] live latency ${latency.toFixed(1)}s > ${LIVE_LATENCY_CHASE_MAX_S}s, chasing to ~${LIVE_LATENCY_CHASE_TARGET_S}s`
    )
    video.currentTime = target
  }, 1000)

  return () => {
    disposed = true
    clearRetryTimer()
    if (chaseTimer !== null) {
      clearInterval(chaseTimer)
      chaseTimer = null
    }
    video.removeEventListener('loadedmetadata', handleReady)
    video.removeEventListener('waiting', onVideoWaiting)
  }
}
