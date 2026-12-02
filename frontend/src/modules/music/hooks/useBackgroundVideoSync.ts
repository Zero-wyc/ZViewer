/**
 * 背景视频同步：画面跟随音频进度，漂移时先去抖 seek 再倍速追赶
 * 可见性按「已就绪 URL = 当前源 URL」派生，切歌自动回到未就绪态
 * 视频恒静音，仅跟随音频 play/pause；调参常量见 constants.ts（BG_VIDEO_*）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePlayerSource } from '@/modules/player'
import {
  BG_VIDEO_CATCHUP_EPSILON_SEC,
  BG_VIDEO_CATCHUP_GAIN_SEC,
  BG_VIDEO_MAX_RATE,
  BG_VIDEO_MIN_RATE,
  BG_VIDEO_SEEK_DEBOUNCE_MS,
  BG_VIDEO_SYNC_THRESHOLD_SEC,
} from '../constants'
import { getPositionSec } from './usePlaybackPosition'
import type {
  MusicVideoBgStatus,
  MusicVideoSource,
} from './useMusicVideoBackground'

export interface BackgroundVideoSyncOptions {
  /** 当前背景视频源（null = 当前曲目无关联视频） */
  source: MusicVideoSource | null
  /** 源解析状态（'ready' 才允许 attach / 播放） */
  status: MusicVideoBgStatus
  /** 音频是否在播放（视频跟随暂停/继续） */
  isPlaying: boolean
}

export function useBackgroundVideoSync({
  source,
  status,
  isPlaying,
}: BackgroundVideoSyncOptions) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const sourceUrl = source?.url ?? null

  /** 已就绪（首帧可播）的源 URL：与当前源一致才认为画面可见 */
  const [readyUrl, setReadyUrl] = useState<string | null>(null)
  const visible = sourceUrl != null && readyUrl === sourceUrl
  /** 背景视频是否已就绪可用于纯净模式（有源即可，不等首帧） */
  const hasSource = sourceUrl != null

  const seekDebounceRef = useRef<number | null>(null)
  const seekPendingRef = useRef<number | null>(null)
  const catchUpRef = useRef(false)
  const { attachSource, cleanup } = usePlayerSource({ videoRef })

  /** 把视频拉回音频进度（长于视频时按视频时长取模）；force 时直接跳 */
  const syncBgVideoTime = useCallback((force: boolean) => {
    const video = videoRef.current
    if (!video || video.readyState < 1) return
    const dur = video.duration
    if (!Number.isFinite(dur) || dur <= 0) return
    const target = getPositionSec() % dur
    if (force) {
      if (seekDebounceRef.current != null) {
        clearTimeout(seekDebounceRef.current)
        seekDebounceRef.current = null
      }
      seekPendingRef.current = null
      catchUpRef.current = false
      if (video.playbackRate !== 1) video.playbackRate = 1
      try {
        video.currentTime = target
      } catch {
        // 引擎未就绪等 seek 失败静默忽略，等待下轮校正
      }
      return
    }
    const drift = target - video.currentTime // 正 = 视频落后于音频
    // readyState < HAVE_FUTURE_DATA 时跳过：DASH/MSE 连续 seek 会引发缓冲风暴
    if (video.readyState < 3) return
    if (Math.abs(drift) > BG_VIDEO_SYNC_THRESHOLD_SEC) {
      // 大漂移：窗口内只刷新目标，最终跳一次
      seekPendingRef.current = target
      if (seekDebounceRef.current == null) {
        seekDebounceRef.current = window.setTimeout(() => {
          seekDebounceRef.current = null
          const pending = seekPendingRef.current
          seekPendingRef.current = null
          if (pending == null) return
          try {
            // 目标按当前时长取模，防止换源
            video.currentTime = pending % (video.duration || 1)
            catchUpRef.current = true // seek 后倍速吸收残余漂移
          } catch {
            // seek 失败静默忽略，等下轮校正
          }
        }, BG_VIDEO_SEEK_DEBOUNCE_MS)
      }
      return
    }
    if (catchUpRef.current) {
      // 追赶模式：倍速渐进吸收，避免二次 seek
      if (Math.abs(drift) <= BG_VIDEO_CATCHUP_EPSILON_SEC) {
        catchUpRef.current = false
        if (video.playbackRate !== 1) video.playbackRate = 1
      } else {
        // 落后加速、超前减速（背景无声，无感知）
        const rate = Math.min(
          BG_VIDEO_MAX_RATE,
          Math.max(BG_VIDEO_MIN_RATE, 1 + drift / BG_VIDEO_CATCHUP_GAIN_SEC)
        )
        if (Math.abs(video.playbackRate - rate) > 0.01) {
          try {
            video.playbackRate = rate
          } catch {
            // ignore
          }
        }
      }
    }
  }, [])

  // 源就绪后 attach（引擎按 format 选 MSE/Direct，直链经后端代理注入 Referer）
  useEffect(() => {
    const video = videoRef.current
    if (!video || status !== 'ready' || !source?.url) {
      return
    }
    void attachSource(video, {
      url: source.url,
      audioUrl: source.audioUrl,
      format: source.format,
      videoCodec: source.videoCodec,
      audioCodec: source.audioCodec,
      // DASH 容器时长不可靠，显式传入以写 MPD duration
      duration: source.duration,
    }).then(() => {
      // attach 可能耗时数秒（CLI DASH 拉 init 段/扫 sidx），完成后需重新对齐并恢复播放
      // 否则早先的 play() 落在未就绪元素上被拒绝，视频停住并被校正循环反复 seek
      syncBgVideoTime(true)
      if (isPlaying) {
        void video.play().catch(() => {
          // ignore：自动播放策略拒绝
        })
      }
    })
  }, [status, source, attachSource, isPlaying, syncBgVideoTime])

  // 卸载释放引擎资源
  useEffect(() => cleanup, [cleanup])

  // 跟随音乐播放/暂停（元素静音）
  useEffect(() => {
    const video = videoRef.current
    if (!video || status !== 'ready') return
    if (isPlaying) {
      void video.play().catch(() => {
        // ignore：自动播放策略拒绝
      })
    } else if (!video.paused) {
      video.pause()
    }
  }, [isPlaying, status])

  // 每秒校正一次；未就绪时不排程
  useEffect(() => {
    if (!sourceUrl) return
    const timer = setInterval(() => syncBgVideoTime(false), 1000)
    return () => clearInterval(timer)
  }, [sourceUrl, syncBgVideoTime])

  // 卸载清 seek 去抖定时器
  useEffect(
    () => () => {
      if (seekDebounceRef.current != null) {
        clearTimeout(seekDebounceRef.current)
        seekDebounceRef.current = null
      }
    },
    []
  )

  /** video 事件接线：首帧可播时升级为可见，metadata 就绪时强制对齐 */
  const videoHandlers = useMemo(
    () => ({
      onLoadedMetadata: () => syncBgVideoTime(true),
      onCanPlay: () => setReadyUrl(sourceUrl),
      onPlaying: () => setReadyUrl(sourceUrl),
    }),
    [syncBgVideoTime, sourceUrl]
  )

  return {
    /** 背景 video 元素 ref（挂到 <video>） */
    videoRef,
    /** 画面是否可显现（源已就绪且首帧可播） */
    visible,
    /** 是否存在可用背景源（纯净模式可用性判定） */
    hasSource,
    /** 手动强制对齐（如外部感知到元信息刷新） */
    syncNow: syncBgVideoTime,
    videoHandlers,
  }
}
