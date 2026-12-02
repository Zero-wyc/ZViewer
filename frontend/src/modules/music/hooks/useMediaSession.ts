/**
 * 把一起听播放状态映射到系统媒体控件（Android 通知栏、iOS 控制中心、桌面媒体键）
 * metadata：封面用当前查看者的图片代理；相对地址须转绝对，系统拉取 artwork 无页面上下文
 * 动作：有控制权走本地引擎，观众走 requestControl 申请
 * 进度：1Hz 轮询 getAudio() 回传，预载升格替换元素后自动跟随新元素
 */
import { useEffect } from 'react'
import { useMusicPlayer } from './useMusicPlayer'
import { getApiUrl } from '@/lib/api'
import { musicCoverUrl } from '../utils/neteaseImage'

/** 浏览器是否支持 Media Session（不支持的桌面/旧环境整体静默跳过） */
function isMediaSessionSupported(): boolean {
  return typeof navigator !== 'undefined' && 'mediaSession' in navigator
}

/** 封面 URL → MediaSession artwork（空封面返回空数组；相对地址转绝对） */
function toArtwork(cover: string | undefined): MediaImage[] {
  if (!cover) return []
  try {
    return [
      {
        src: new URL(
          musicCoverUrl(cover, 600, getApiUrl()),
          window.location.href
        ).href,
      },
    ]
  } catch {
    return []
  }
}

/**
 * 同步播放状态到系统媒体控件。挂在 MusicPlayerProvider 内的常驻壳层
 * （MusicAppShell ShellInner）——provider 实例唯一（外层复用或自建），
 * 不会重复注册动作处理器。
 */
export function useMediaSessionSync(): void {
  const {
    isPlaying,
    currentSong,
    canControl,
    togglePlay,
    next,
    prev,
    seek,
    requestControl,
    getAudio,
  } = useMusicPlayer()

  // 换曲或播放开始时重设 metadata；部分实现仅在播放起始读取
  useEffect(() => {
    if (!isMediaSessionSupported() || typeof MediaMetadata !== 'function') {
      return
    }
    if (!currentSong) {
      navigator.mediaSession.metadata = null
      return
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentSong.name,
      artist: currentSong.artist || undefined,
      album: currentSong.album || undefined,
      artwork: toArtwork(currentSong.cover),
    })
  }, [currentSong, isPlaying])

  useEffect(() => {
    if (!isMediaSessionSupported()) return
    navigator.mediaSession.playbackState = currentSong
      ? isPlaying
        ? 'playing'
        : 'paused'
      : 'none'
  }, [isPlaying, currentSong])

  useEffect(() => {
    if (!isMediaSessionSupported()) return
    const { mediaSession } = navigator

    /** 仅在暂停态响应 play */
    const handlePlay = () => {
      if (!canControl) {
        requestControl('play')
        return
      }
      const audio = getAudio()
      if (audio?.paused) togglePlay()
    }
    /** 仅在播放态响应 pause */
    const handlePause = () => {
      if (!canControl) {
        requestControl('pause')
        return
      }
      const audio = getAudio()
      if (audio && !audio.paused) togglePlay()
    }
    /** 快进/快退，单位秒（锁屏 ±10s 按钮） */
    const handleSeekBy = (offsetSec: number) => {
      if (offsetSec <= 0) return
      const audio = getAudio()
      const base = audio ? audio.currentTime : 0
      const target = Math.max(0, base + offsetSec)
      if (canControl) {
        seek(target)
      } else {
        requestControl('seek', target)
      }
    }

    /** 不支持的 action 会抛 NotSupportedError，逐个捕获 */
    const setHandler = (
      action: MediaSessionAction,
      handler: (details: MediaSessionActionDetails) => void
    ) => {
      try {
        mediaSession.setActionHandler(action, handler)
      } catch {
        // ignore
      }
    }

    setHandler('play', handlePlay)
    setHandler('pause', handlePause)
    setHandler('previoustrack', () => {
      if (!canControl) {
        requestControl('prev')
        return
      }
      prev()
    })
    setHandler('nexttrack', () => {
      if (!canControl) {
        requestControl('next')
        return
      }
      next()
    })
    setHandler('seekto', (details) => {
      if (details.seekTime == null) return
      if (canControl) {
        seek(details.seekTime)
      } else {
        requestControl('seek', details.seekTime)
      }
    })
    setHandler('seekbackward', (details) =>
      handleSeekBy(-(details.seekOffset ?? 10))
    )
    setHandler('seekforward', (details) =>
      handleSeekBy(details.seekOffset ?? 10)
    )
    setHandler('stop', handlePause)

    return () => {
      // 清空处理器，避免悬挂闭包引用旧引擎
      for (const action of [
        'play',
        'pause',
        'previoustrack',
        'nexttrack',
        'seekto',
        'seekbackward',
        'seekforward',
        'stop',
      ] as MediaSessionAction[]) {
        try {
          mediaSession.setActionHandler(action, null)
        } catch {
          // ignore
        }
      }
    }
  }, [canControl, togglePlay, next, prev, seek, requestControl, getAudio])

  // 播放期间 1Hz 回传进度
  useEffect(() => {
    if (!isMediaSessionSupported()) return
    if (!isPlaying) return
    const update = () => {
      const audio = getAudio()
      if (!audio) return
      const duration = audio.duration
      // 无时长（未加载完/直播流）不回传
      if (!Number.isFinite(duration) || duration <= 0) return
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: audio.playbackRate || 1,
          position: Math.min(Math.max(audio.currentTime, 0), duration),
        })
      } catch {
        // 非法 position 会被部分实现拒绝
      }
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [isPlaying, currentSong, getAudio])

  // 卸载时清空系统栏，避免残留上一会话曲目
  useEffect(() => {
    if (!isMediaSessionSupported()) return
    const { mediaSession } = navigator
    return () => {
      mediaSession.metadata = null
      mediaSession.playbackState = 'none'
    }
  }, [])
}
