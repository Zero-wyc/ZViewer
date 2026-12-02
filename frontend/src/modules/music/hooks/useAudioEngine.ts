import { useCallback, useEffect, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import { message } from '@/components/ui/message'
import { useMusicStore } from '../store'
import { useMusicSettingsStore } from '../store-settings'
import type { MusicQueueItem, PlayMode } from '../types'
import {
  mountMediaElement,
  playAudioWithRetry,
  unmountMediaElement,
} from './audioElement'
import { loudnessNormalizer } from '../audio/loudnessNormalizer'
import { t } from '@/i18n'

/** 距结尾 45s 才把预载元素升为 auto：提前拉整段音频会消耗签名直链流量额度 */
const PRELOAD_EAGER_WINDOW_SEC = 45

interface UseAudioEngineOptions {
  /** 本地音量镜像（创建音频元素时应用；音量本身由调用方持有状态） */
  volumeRef: MutableRefObject<number>
  /** ended 处理器的最新实现（随依赖重建，经 ref 间接调用） */
  endedHandlerRef: MutableRefObject<() => void>
  /** 播放失败处理器：返回 true 表示调用方已处理，引擎不再弹提示 */
  onErrorRef?: MutableRefObject<(() => boolean) | null>
  /**
   * 流失效自愈：返回 true 表示调用方已接管，参数为 MediaError.code
   * onErrorRef 处理「播不了」换下一首，本回调处理「地址失效」原地续播
   */
  onStreamErrorRef?: MutableRefObject<((code?: number) => boolean) | null>
  /** 预载目标（下一首；null 表示无需预载）——顺序/随机规则由调用方决定 */
  peekNextSong: () => MusicQueueItem | null
  /** 队列条目 → 音频流地址（B站 条目取已解析缓存） */
  buildUrl: (item: MusicQueueItem) => string
  /** 预载 effect 的重算依赖：当前曲目、队列、播放模式 */
  currentKey: string | null
  queue: MusicQueueItem[]
  playMode: PlayMode
}

export interface AudioEngine {
  /** 主播放元素（未创建前为 null；同步状态与自检只读） */
  audioRef: MutableRefObject<HTMLAudioElement | null>
  /** 惰性获取主播放元素（首次调用创建并挂 DOM，创建时应用持久化音量） */
  getAudio: () => HTMLAudioElement
  /**
   * 加载流地址并起播/暂停；预载元素已缓冲同一首则升格并迁移监听，免去重新加载
   * trackKey 用于响度增益缓存
   */
  playSource: (
    url: string,
    positionSec: number,
    shouldPlay: boolean,
    trackKey?: string | null
  ) => void
  /** 同一地址重连并清 error 态，不产生新的签名请求 */
  reloadAt: (positionSec: number) => void
  /** 房间媒体拆除：暂停主/预载元素；full 时连 src 一并丢弃（断线仅暂停） */
  stopAll: (full: boolean) => void
  /** 卸载释放：主/预载元素资源全清并清空内部引用 */
  dispose: () => void
}

/**
 * 一起听音频引擎：主播放元素与无缝预载元素的生命周期
 * 本 hook 只管元素（创建、挂 DOM、事件、预缓冲、升格、释放）；播什么由调用方决定
 * 事件处理器经 currentTarget/ref 访问状态，可在主播放元素与预载元素间迁移
 */
export function useAudioEngine({
  volumeRef,
  endedHandlerRef,
  onErrorRef,
  onStreamErrorRef,
  peekNextSong,
  buildUrl,
  currentKey,
  queue,
  playMode,
}: UseAudioEngineOptions): AudioEngine {
  /** 主播放元素（惰性创建，不挂 React 树） */
  const audioRef = useRef<HTMLAudioElement | null>(null)
  /** 换曲后的起始进度（loadedmetadata 时应用） */
  const pendingSeekRef = useRef(0)
  /** 无缝衔接的预缓冲元素 */
  const preloadRef = useRef<HTMLAudioElement | null>(null)
  const gaplessPlayback = useMusicSettingsStore((s) => s.gaplessPlayback)

  /** 惰性获取 audio 元素（首次使用时创建并挂 DOM，创建时应用持久化音量） */
  const getAudio = useCallback(() => {
    if (!audioRef.current) {
      const audio = new Audio()
      audio.preload = 'auto'
      audio.muted = volumeRef.current === 0
      audio.volume = volumeRef.current
      mountMediaElement(audio)
      // 登记响度分析，开始播放时才建 captureStream 支路
      loudnessNormalizer.attach(audio)
      audioRef.current = audio
    }
    return audioRef.current
  }, [volumeRef])

  /** 六个音频事件的稳定 handler（用 useState 惰性初始化，避免 render 期读写 ref） */
  const [audioHandlers] = useState<{
    timeupdate: (e: Event) => void
    play: () => void
    pause: (e: Event) => void
    ended: () => void
    loadedmetadata: (e: Event) => void
    error: (e: Event) => void
  }>(() => ({
    timeupdate: (e) => {
      const el = e.currentTarget as HTMLAudioElement
      useMusicStore.getState().setPositionSec(el.currentTime)
      // 临近切歌才升为 auto：签名额度按流量消耗，提前拉整段音频会白烧额度
      const preload = preloadRef.current
      if (preload != null && preload.preload !== 'auto') {
        const remain = el.duration - el.currentTime
        if (Number.isFinite(remain) && remain <= PRELOAD_EAGER_WINDOW_SEC) {
          preload.preload = 'auto'
        }
      }
    },
    play: () => {
      useMusicStore.getState().setPlaying(true)
    },
    pause: (e) => {
      // 媒体报错导致的 paused 不是用户暂停；置 isPlaying=false 会广播给全房间
      // 房主端表现为自己停住且点播放无反应
      if ((e.currentTarget as HTMLAudioElement).error) return
      useMusicStore.getState().setPlaying(false)
    },
    ended: () => {
      endedHandlerRef.current()
    },
    loadedmetadata: (e) => {
      // 换曲后的起始进度（如观众从房主进度起播）
      const el = e.currentTarget as HTMLAudioElement
      if (pendingSeekRef.current > 0) {
        try {
          el.currentTime = pendingSeekRef.current
        } catch {
          // ignore
        }
        pendingSeekRef.current = 0
      }
    },
    error: (e) => {
      // 流加载失败：无版权/VIP/解析失败，或直链过期；直链模式不回退代理流
      const el = e.currentTarget as HTMLAudioElement
      console.error(
        '[useListenTogether] 音频流加载失败:',
        el.error?.code,
        el.error?.message
      )
      // 调用方优先处理
      if (onErrorRef?.current?.() === true) return
      // 其次交给地址失效自愈回调
      if (onStreamErrorRef?.current?.(el.error?.code) === true) return
      message.error(t('音频加载失败，请稍后重试或切换其他曲目'))
    },
  }))

  /** 在指定音频元素上挂载生命周期事件（初始化/升格共用） */
  const attachAudioHandlers = useCallback(
    (el: HTMLAudioElement) => {
      el.addEventListener('timeupdate', audioHandlers.timeupdate)
      el.addEventListener('play', audioHandlers.play)
      el.addEventListener('pause', audioHandlers.pause)
      el.addEventListener('ended', audioHandlers.ended)
      el.addEventListener('loadedmetadata', audioHandlers.loadedmetadata)
      el.addEventListener('error', audioHandlers.error)
    },
    [audioHandlers]
  )

  /** 从指定音频元素上卸载生命周期事件（升格时从旧主元素移除） */
  const detachAudioHandlers = useCallback(
    (el: HTMLAudioElement) => {
      el.removeEventListener('timeupdate', audioHandlers.timeupdate)
      el.removeEventListener('play', audioHandlers.play)
      el.removeEventListener('pause', audioHandlers.pause)
      el.removeEventListener('ended', audioHandlers.ended)
      el.removeEventListener('loadedmetadata', audioHandlers.loadedmetadata)
      el.removeEventListener('error', audioHandlers.error)
    },
    [audioHandlers]
  )

  /** 停止并释放元素，同时从 DOM 移除 */
  const resetAudioElement = useCallback((el: HTMLAudioElement) => {
    el.pause()
    el.removeAttribute('src')
    try {
      // 空源 load() 中止加载并释放缓冲
      el.load()
    } catch {
      // ignore
    }
    loudnessNormalizer.detach(el)
    unmountMediaElement(el)
  }, [])

  // handler 元素无关，升格时随元素迁移
  useEffect(() => {
    const audio = getAudio()
    attachAudioHandlers(audio)
    return () => detachAudioHandlers(audio)
  }, [getAudio, attachAudioHandlers, detachAudioHandlers])

  // 预缓冲下一首，切歌时近乎零等待
  useEffect(() => {
    const target = peekNextSong()
    // 封面预取：重复 URL 由浏览器 HTTP 缓存兜底
    if (target?.cover) {
      const img = new Image()
      img.src = target.cover
    }
    const targetUrl = target ? buildUrl(target) : null
    // 目标未变且预载健康时复用，避免无关变化触发重复加载
    const existing = preloadRef.current
    if (
      gaplessPlayback &&
      targetUrl != null &&
      existing != null &&
      existing.src === targetUrl &&
      existing.error == null
    ) {
      return
    }
    // 退役旧预载元素；已升格的槽位为 null，不会误停主播放
    if (existing) {
      resetAudioElement(existing)
    }
    preloadRef.current = null
    // 空地址不建预载元素：src='' 会被当成当前页面 URL 加载 HTML
    if (!gaplessPlayback || !target || !targetUrl) return
    const el = new Audio()
    // 只取元数据：签名额度按流量消耗，临近切歌时由 timeupdate 升为 auto
    el.preload = 'metadata'
    // 预载元素同步主元素音量/静音
    const currentAudio = audioRef.current
    if (currentAudio) {
      el.volume = currentAudio.volume
      el.muted = currentAudio.muted
    }
    // 挂 DOM，升格后承载 MediaSession
    mountMediaElement(el)
    loudnessNormalizer.attach(el)
    el.src = targetUrl
    preloadRef.current = el
    return () => {
      // 已升格的元素不再由 preloadRef 指向，不能暂停
      if (preloadRef.current === el) {
        el.pause()
        preloadRef.current = null
        loudnessNormalizer.detach(el)
      }
    }
  }, [
    gaplessPlayback,
    peekNextSong,
    buildUrl,
    currentKey,
    queue,
    playMode,
    resetAudioElement,
  ])

  const playSource = useCallback(
    (
      url: string,
      positionSec: number,
      shouldPlay: boolean,
      trackKey?: string | null
    ) => {
      // 空地址不写 src：src='' 会被当成当前页面 URL 加载 HTML
      if (!url) return
      const audio = getAudio()
      // 换曲先按缓存增益就位，随后测量收敛
      loudnessNormalizer.beginTrack(trackKey ?? null)

      // 预载升格：同 URL 且元数据就绪、无错误时复用已缓冲元素
      const preloaded = preloadRef.current
      if (
        preloaded != null &&
        preloaded !== audio &&
        preloaded.src === url &&
        preloaded.readyState >= HTMLMediaElement.HAVE_METADATA &&
        preloaded.error == null
      ) {
        // 先摘事件再暂停，避免误镜像暂停状态
        detachAudioHandlers(audio)
        // 旧元素退出 DOM 并释放响度分析支路
        audio.pause()
        loudnessNormalizer.detach(audio)
        unmountMediaElement(audio)
        // 接管角色并清空预载槽
        attachAudioHandlers(preloaded)
        audioRef.current = preloaded
        preloadRef.current = null
        // 同步音量/静音
        preloaded.volume = audio.volume
        preloaded.muted = audio.muted
        if (positionSec > 0) {
          try {
            preloaded.currentTime = positionSec
          } catch {
            // ignore
          }
        }
        if (shouldPlay) {
          playAudioWithRetry(preloaded)
        } else {
          preloaded.pause()
        }
        return
      }

      // error 置位时只改 currentTime 无效，必须 load() 才能清 error
      if (audio.src === url && audio.readyState >= 1 && audio.error == null) {
        // 同一曲目且元数据就绪：直接 seek
        try {
          audio.currentTime = positionSec
        } catch {
          // ignore
        }
      } else {
        // 否则记录起始进度，待 loadedmetadata 应用
        pendingSeekRef.current = positionSec
        if (audio.src !== url || audio.error != null) {
          audio.src = url
          audio.load()
        }
      }
      if (shouldPlay) {
        playAudioWithRetry(audio)
      } else {
        audio.pause()
      }
    },
    [getAudio, attachAudioHandlers, detachAudioHandlers]
  )

  /** 同一地址重连：load() 清除 MediaError，从断点续播且不产生新签名请求 */
  const reloadAt = useCallback(
    (positionSec: number) => {
      const audio = getAudio()
      if (!audio.src) return
      const target = Math.max(0, Number.isFinite(positionSec) ? positionSec : 0)
      pendingSeekRef.current = target
      try {
        audio.load()
      } catch {
        // ignore
      }
      playAudioWithRetry(audio)
    },
    [getAudio]
  )

  /** 停止指定元素；full 时丢弃 src（预载元素同时从 DOM 移除，防隐藏元素残留） */
  const stopAll = useCallback((full: boolean) => {
    const stopEl = (el: HTMLAudioElement) => {
      el.pause()
      if (full) {
        el.removeAttribute('src')
        el.load()
      }
    }
    if (audioRef.current) stopEl(audioRef.current)
    if (preloadRef.current) {
      stopEl(preloadRef.current)
      if (full) {
        // 引用即将丢弃，从 DOM 移除以便 GC
        loudnessNormalizer.detach(preloadRef.current)
        unmountMediaElement(preloadRef.current)
        preloadRef.current = null
      }
    }
  }, [])

  const dispose = useCallback(() => {
    const audio = audioRef.current
    if (audio) {
      audio.pause()
      audio.srcObject = null
      audio.removeAttribute('src')
      audio.load()
      loudnessNormalizer.detach(audio)
      unmountMediaElement(audio)
    }
    audioRef.current = null
    const preload = preloadRef.current
    if (preload) {
      preload.pause()
      preload.removeAttribute('src')
      try {
        preload.load()
      } catch {
        // ignore
      }
      loudnessNormalizer.detach(preload)
      unmountMediaElement(preload)
    }
    preloadRef.current = null
    pendingSeekRef.current = 0
  }, [])

  return { audioRef, getAudio, playSource, reloadAt, stopAll, dispose }
}
