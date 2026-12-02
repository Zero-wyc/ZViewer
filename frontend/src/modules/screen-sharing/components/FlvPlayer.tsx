/** HTTP-FLV 拉流播放器：ArtPlayer 提供视频元素，外壳与控制栏由 PlayerChrome 提供；拉流与重连走统一引擎路由 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Artplayer from 'artplayer'
import type { Option } from 'artplayer'
import { configureArtStatics } from '@/modules/art-player'
import { usePlayerSource } from '@/modules/player'
import type { FlvRuntimeEvents, PlayerSource } from '@/modules/player'
import { PlayerChrome, type PlayerChromeStatus } from './PlayerChrome'
import '@/modules/art-player/art-overrides.css'
import { t } from '@/i18n'

/** flv.js 统计：STATISTICS_INFO 只给网络层数据；fps 由 decodedFrames 差值计算，总码率约为 speed × 8 */
export interface FlvStatistics {
  /** 下载速度，KB/s */
  speed: number
  /** 近似总码率，Kbps = speed × 8 */
  totalDataRate: number
  /** 帧率，fps，由 decodedFrames 差值计算 */
  fps: number
  /** 已解码帧数 */
  decodedFrames: number
  /** 丢帧数 */
  droppedFrames: number
}

interface FlvPlayerProps {
  /** HTTP-FLV 地址，与页面同源同端口 */
  src: string
  autoPlay?: boolean
  /** 默认静音以绕过自动播放策略 */
  muted?: boolean
  className?: string
  onError?: (error: Error) => void
  onStatusChange?: (
    status: 'connecting' | 'playing' | 'error' | 'stopped'
  ) => void
  /** 每秒触发 */
  onStatistics?: (stats: FlvStatistics) => void
  isWebFullscreen?: boolean
  onToggleWebFullscreen?: () => void
  commentPanel?: ReactNode
  /** 手机竖屏非全屏时的评论入口 */
  onOpenCommentSheet?: () => void
}

type StreamStatus = 'connecting' | 'playing' | 'error' | 'stopped'

export function FlvPlayer({
  src,
  autoPlay = true,
  muted = true,
  className,
  onError,
  onStatusChange,
  onStatistics,
  isWebFullscreen = false,
  onToggleWebFullscreen,
  commentPanel,
  onOpenCommentSheet,
}: FlvPlayerProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [reloadVersion, setReloadVersion] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isMuted, setIsMuted] = useState(muted)
  const [streamStatus, setStreamStatus] = useState<StreamStatus>('connecting')

  // 回调存 ref，避免内联函数引用变化触发 effect 重建
  const onErrorRef = useRef(onError)
  const onStatusChangeRef = useRef(onStatusChange)
  const onStatisticsRef = useRef(onStatistics)
  const mutedRef = useRef(muted)
  const autoPlayRef = useRef(autoPlay)

  useEffect(() => {
    onErrorRef.current = onError
    onStatusChangeRef.current = onStatusChange
    onStatisticsRef.current = onStatistics
    mutedRef.current = muted
    autoPlayRef.current = autoPlay
  }, [onError, onStatusChange, onStatistics, muted, autoPlay])

  // attach / cleanup 由 usePlayerSource 管理；直播错误由引擎退避重连并经 flvRuntimeEvents 上报，不走全局提示
  const { attachSource, cleanup } = usePlayerSource({ videoRef })

  // STATISTICS_INFO 不含 fps，按 decodedFrames 差值计算
  const lastStatsTimeRef = useRef(0)
  const lastDecodedFramesRef = useRef(0)

  // src 变化或手动刷新时重建
  useEffect(() => {
    const container = containerRef.current
    if (!container || !src) return

    configureArtStatics()

    setLoading(true)
    setErrorMsg(null)
    setStreamStatus('connecting')
    onStatusChangeRef.current?.('connecting')
    lastStatsTimeRef.current = 0
    lastDecodedFramesRef.current = 0

    // isLive 隐藏进度条与时间显示
    const art = new Artplayer({
      container,
      url: '',
      lang: 'zh-cn',
      isLive: true,
      muted: mutedRef.current,
      autoplay: false,
      // 暂停交给控制栏，禁用单击视频
      click: false,
      hotkey: false,
      pip: false,
      screenshot: false,
      setting: false,
      loop: false,
      flip: false,
      playbackRate: false,
      aspectRatio: false,
      // 原生全屏与控制栏由自定义控制栏接管
      fullscreen: false,
      fullscreenWeb: false,
      subtitleOffset: false,
      miniProgressBar: false,
      airplay: false,
      mutex: true,
      backdrop: true,
      playsInline: true,
      moreVideoAttr: {
        playsInline: true,
      },
      controls: [],
    } as Option)
    // 空 url 会一直显示 loading，延迟隐藏
    const hideLoadingTimer = setTimeout(() => {
      art.loading.show = false
    }, 100)

    const video = art.video
    video.muted = mutedRef.current
    videoRef.current = video

    // 同步播放与静音状态到控制栏
    const handlePlay = () => setIsPlaying(true)
    const handlePause = () => setIsPlaying(false)
    const handleVolumeChange = () => setIsMuted(video.muted)
    video.addEventListener('play', handlePlay)
    video.addEventListener('pause', handlePause)
    video.addEventListener('volumechange', handleVolumeChange)

    // click:false 未必挡住点击暂停，在 capture 阶段拦截 click/dblclick
    const blockVideoClick = (e: Event) => {
      if (e.target === video) {
        e.stopImmediatePropagation()
        e.preventDefault()
      }
    }
    video.addEventListener('click', blockVideoClick, true)
    video.addEventListener('dblclick', blockVideoClick, true)

    // 事件经 ref 转发，引擎闭包持有的回调稳定
    const runtimeEvents: FlvRuntimeEvents = {
      onRetrying: (attempt, max) => {
        console.log(`[FlvPlayer] retrying ${attempt}/${max}`)
        setStreamStatus('connecting')
        onStatusChangeRef.current?.('connecting')
      },
      onReady: () => {
        setLoading(false)
        setErrorMsg(null)
        setStreamStatus('playing')
        onStatusChangeRef.current?.('playing')
      },
      onExhausted: (message) => {
        console.error('[FlvPlayer] exhausted:', message)
        const err = new Error(message)
        setErrorMsg(message)
        onErrorRef.current?.(err)
        setStreamStatus('error')
        onStatusChangeRef.current?.('error')
      },
      onStreamEnd: () => {
        setStreamStatus('stopped')
        onStatusChangeRef.current?.('stopped')
      },
      onStatistics: (info) => {
        const now = performance.now()
        let fps = 0
        if (lastStatsTimeRef.current > 0) {
          const dt = (now - lastStatsTimeRef.current) / 1000
          const frameDelta = info.decodedFrames - lastDecodedFramesRef.current
          if (dt > 0 && frameDelta >= 0) {
            fps = Math.round(frameDelta / dt)
          }
        }
        lastStatsTimeRef.current = now
        lastDecodedFramesRef.current = info.decodedFrames

        onStatisticsRef.current?.({
          speed: Math.round(info.speed),
          totalDataRate: Math.round(info.speed * 8),
          fps,
          decodedFrames: info.decodedFrames,
          droppedFrames: info.droppedFrames,
        })
      },
    }

    const source: PlayerSource = {
      url: src,
      format: 'flv',
      isLive: true,
      flvRuntimeEvents: runtimeEvents,
    }

    void attachSource(video, source)
      .then(() => {
        // 部分流的 MEDIA_INFO 早于 resolve 到达，这里再关一次 loading
        setLoading(false)
        setErrorMsg(null)
        setStreamStatus('playing')
        onStatusChangeRef.current?.('playing')

        // 自动播放失败时静音重试
        if (autoPlayRef.current) {
          const tryPlay = async () => {
            try {
              const ret = video.play()
              if (ret && typeof ret.catch === 'function') {
                await ret.catch(async (err: Error) => {
                  console.warn('[FlvPlayer] autoplay failed:', err)
                  if (!video.muted) {
                    video.muted = true
                    try {
                      await video.play()
                      console.log('[FlvPlayer] muted autoplay succeeded')
                    } catch (mutedErr) {
                      console.warn(
                        '[FlvPlayer] muted autoplay failed:',
                        mutedErr
                      )
                    }
                  }
                })
              }
            } catch (err) {
              console.warn('[FlvPlayer] autoplay failed:', err)
            }
          }
          void tryPlay()
        }
      })
      .catch((err: unknown) => {
        // attach 失败：metadata 超时或 flv.js 不可用
        const message = err instanceof Error ? err.message : t('直播流连接失败')
        console.error('[FlvPlayer] attach failed:', err)
        setErrorMsg(message)
        onErrorRef.current?.(err instanceof Error ? err : new Error(message))
        setStreamStatus('error')
        onStatusChangeRef.current?.('error')
      })

    // buffered 有数据但播放卡死时，向前跳转恢复
    const handleWaiting = () => {
      if (video.readyState < 3) {
        const buffered = video.buffered
        if (buffered.length > 0) {
          const bufferedEnd = buffered.end(buffered.length - 1)
          if (bufferedEnd - video.currentTime > 0.5) {
            video.currentTime = bufferedEnd - 0.3
            console.log(
              '[FlvPlayer] recovered from stall, seek to',
              video.currentTime
            )
          }
        }
      }
    }
    video.addEventListener('waiting', handleWaiting)

    // 未触发 waiting 的卡死由定时器检测
    const stallCheckTimer = setInterval(() => {
      if (!video.paused && video.readyState < 3) {
        const buffered = video.buffered
        if (buffered.length > 0) {
          const bufferedEnd = buffered.end(buffered.length - 1)
          if (bufferedEnd - video.currentTime > 0.5) {
            video.currentTime = bufferedEnd - 0.3
            console.log(
              '[FlvPlayer] recovered from stall (timer), seek to',
              video.currentTime
            )
          }
        }
      }
    }, 3000)

    return () => {
      video.removeEventListener('waiting', handleWaiting)
      video.removeEventListener('play', handlePlay)
      video.removeEventListener('pause', handlePause)
      video.removeEventListener('volumechange', handleVolumeChange)
      video.removeEventListener('click', blockVideoClick, true)
      video.removeEventListener('dblclick', blockVideoClick, true)
      videoRef.current = null
      clearInterval(stallCheckTimer)
      clearTimeout(hideLoadingTimer)
      cleanup()
      try {
        art.destroy(false)
      } catch (err) {
        console.warn('[FlvPlayer] art destroy error:', err)
      }
    }
  }, [src, reloadVersion, attachSource, cleanup])

  const handleTogglePlayPause = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      void video.play().catch(() => {})
    } else {
      video.pause()
    }
  }, [])

  const handleToggleMute = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    video.muted = !video.muted
  }, [])

  const handleRefresh = useCallback(() => {
    setReloadVersion((v) => v + 1)
  }, [])

  return (
    <PlayerChrome
      className={className}
      status={streamStatus as PlayerChromeStatus}
      sourceLabel={t('OBS 推流')}
      isPlaying={isPlaying}
      isMuted={isMuted}
      onTogglePlayPause={handleTogglePlayPause}
      onToggleMute={handleToggleMute}
      onRefresh={handleRefresh}
      loading={loading}
      errorMsg={errorMsg}
      webFullscreen={isWebFullscreen}
      onToggleWebFullscreen={() => onToggleWebFullscreen?.()}
      commentPanel={commentPanel}
      onOpenCommentSheet={onOpenCommentSheet}
      canOpenCommentSheet={!isWebFullscreen}
      overlayOwner="flv-player"
    >
      <div ref={containerRef} className="h-full w-full" />
    </PlayerChrome>
  )
}
