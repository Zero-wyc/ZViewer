/**
 * 订阅 sync-heartbeat（source='server'），服务器每 2s 恒定广播，房主在线/离线同一路径
 * 观众跟随服务器进度，房主保留本地操作和卡死检测，直播源跳过进度校正
 * 本地进度 15s 零推进时重载（30s 冷却）
 */
import { useEffect, useRef, useCallback } from 'react'
import { restoreStateSnapshot } from '@/modules/sync-playback/services/state-merge'
import type { RefObject, MutableRefObject } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { message } from '@/components/ui/message'
import { useRoomStore } from '@/store/roomStore'
import type { WatchTogetherState } from '@/modules/sync-playback/types'
import type {
  ControlPayload,
  SyncHeartbeatPayload,
} from '@/modules/sync-playback/types'
import {
  SOCKET_EVENT,
  CHECK_STATUS_INTERVAL_MS,
} from '@/modules/sync-playback/constants'
import { safePlay } from '@/modules/sync-playback/safePlay'
import { wasUserPaused } from '@/modules/player/services/pause-intent'
import { ensureLivePlaying } from '@/modules/sync-playback/live-start'
import {
  executeSeek,
  getHeartbeatCorrection,
} from '@/modules/sync-playback/services'
import type { SeekToResult } from '@/modules/sync-playback/services'
import type { ServerHeartbeatPayload, CheckStatusAckData } from '../types'
import { isVideoSourceExpired } from '../services/url-expiry'
import { t } from '@/i18n'

export interface UseServerHeartbeatOptions {
  /** 房间 ID（自检上报需要，服务端据此校验在房） */
  roomId: string
  isHostRef: MutableRefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
  suppressEventsRef: MutableRefObject<boolean>
  setWatchTogether: (state: WatchTogetherState) => void
  /** 当前播放状态（用于 URL 过期检测） */
  watchTogether: WatchTogetherState
  /** seek：MSE 流不重建 MediaSource，由 useVideoSource 提供 */
  seekTo: (video: HTMLVideoElement, targetTime: number) => Promise<SeekToResult>
  /** MSE seek 失败时调用，用 forceReload 重新加载 */
  reloadVideo: (video: HTMLVideoElement) => Promise<void>
}

export type UseServerHeartbeatReturn = void

/** 除 currentTime 外状态是否等价：心跳每 2s 到达，只在不进度字段变化时写 store */
function isSameExceptProgress(
  a: WatchTogetherState,
  b: WatchTogetherState
): boolean {
  const keys = new Set([
    ...(Object.keys(a) as (keyof WatchTogetherState)[]),
    ...(Object.keys(b) as (keyof WatchTogetherState)[]),
  ])
  for (const key of keys) {
    if (key === 'currentTime') continue
    if (a[key] !== b[key]) return false
  }
  return true
}

export function useServerHeartbeat({
  roomId,
  isHostRef,
  videoRef,
  suppressEventsRef,
  setWatchTogether,
  watchTogether,
  seekTo,
  reloadVideo,
}: UseServerHeartbeatOptions): UseServerHeartbeatReturn {
  const { socket } = useSocket()
  const latestAnchorRef = useRef(0)
  const resumeHostRef = useRef<HTMLVideoElement | null>(null)
  const hostLeftNotifiedRef = useRef(false)
  // 房主离线后观众自主控制，不再应用服务器心跳
  const hostOfflineRef = useRef(false)
  // 重连后首次心跳走平滑同步
  const reconnectTransitionRef = useRef(false)
  const reconnectSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  const urlExpiredRef = useRef(false)
  // 已处理的 error 签名，避免同一个 error 重复提示
  const lastErrorSignatureRef = useRef<string | null>(null)
  const watchTogetherRef = useRef(watchTogether)
  useEffect(() => {
    watchTogetherRef.current = watchTogether
  }, [watchTogether])
  // 硬 seek 并发锁（executeSeek 要求）
  const isReloadingRef = useRef(false)
  // 卡死看门狗：记录上次进度、推进时刻与重载时刻
  const stallWatchRef = useRef({
    lastTime: -1,
    lastAdvancedAt: 0,
    lastReloadAt: 0,
  })
  // 事件抑制跳过的心跳计数，用于发现抑制泄漏
  const suppressedSkipCountRef = useRef(0)

  const handleServerHeartbeat = useCallback(
    (payload: ServerHeartbeatPayload) => {
      // 下载期间抑制事件，提前释放会破坏抑制标记并让旧源 video 事件回环；
      // 下载完成后下一帧心跳自然应用最新状态
      if (suppressEventsRef.current) {
        // 累计超过 5min 抑制租约说明 acquire/release 不配对，校正链被静默拦截
        suppressedSkipCountRef.current += 1
        if (suppressedSkipCountRef.current % 15 === 0) {
          console.warn(
            `[useServerHeartbeat] 已连续 ${suppressedSkipCountRef.current} 次心跳因事件抑制被跳过（约 ${suppressedSkipCountRef.current * 2}s）——若非源切换/缓冲下载期间出现，请检查抑制配对`
          )
        }
        return
      }
      if (suppressedSkipCountRef.current > 0) {
        suppressedSkipCountRef.current = 0
      }

      // 房主离线时，观众仍然跟随服务器时间轴。
      // 旧行为是「离线后各自自主控制」，几个人各拖一次进度，房间就再也回不到同一位置。
      // URL 过期由 video error 检测，不依赖这个早退。
      const current = useRoomStore.getState().watchTogether
      const anchor = payload.state.updatedAt
      if (!isHostRef.current && anchor !== undefined) {
        if (anchor < Math.max(latestAnchorRef.current, current.updatedAt ?? 0))
          return
        latestAnchorRef.current = anchor
      }
      // 房主已切片时，旧片的心跳不能控制新片的进度和播放状态。
      if (isHostRef.current && payload.state.sourceUrl !== current.sourceUrl) {
        return
      }
      const state = restoreStateSnapshot(current, payload.state)
      const video = videoRef.current

      // 重连过渡：进度差大于 10s 时提示并延迟 seek
      if (reconnectTransitionRef.current && !isHostRef.current) {
        reconnectTransitionRef.current = false
        if (video && !Number.isNaN(video.currentTime) && video.currentSrc) {
          const diff = Math.abs(video.currentTime - state.currentTime)
          if (diff > 10) {
            // 差异大：提示后延迟 2s seek，避免突兀跳转
            message.info(t('房主已重连，即将同步进度，2 秒后自动同步'))
            if (reconnectSyncTimerRef.current) {
              clearTimeout(reconnectSyncTimerRef.current)
            }
            reconnectSyncTimerRef.current = setTimeout(() => {
              if (isHostRef.current || videoRef.current !== video) return
              try {
                video.currentTime = state.currentTime
              } catch {
                // ignore
              }
            }, 2000)
            // 放行其他状态同步（play/pause/rate），但跳过 currentTime seek
            suppressEventsRef.current = true
            setWatchTogether(state)
            if (state.isPlaying && video.paused) {
              void safePlay(video)
            } else if (!state.isPlaying && !video.paused) {
              video.pause()
            }
            if (video.playbackRate !== state.playbackRate) {
              video.playbackRate = state.playbackRate
            }
            suppressEventsRef.current = false
            return
          }
          // 差异 ≤10s：交给后续软同步逻辑
        }
      }

      // 只在不进度字段变化时写 store，避免每 2s 心跳触发全量重渲染
      // 房主端不写：房主 store 由本地 video 事件维护，用服务器值覆盖会让控制栏显示来回跳
      if (
        !isHostRef.current &&
        !isSameExceptProgress(watchTogetherRef.current, state)
      ) {
        setWatchTogether(state)
      }

      if (!video) return

      // URL 过期后不再应用状态（等待房主重连）
      if (urlExpiredRef.current) {
        return
      }

      // The online host renews Bilibili sources; keep playback going until the replacement arrives

      // 房主断线时会被动暂停。只在重新入房后恢复这一次，普通心跳不干预手动播放或暂停。
      const host = isHostRef.current
      const resumeHost =
        host && resumeHostRef.current === video && !wasUserPaused(video)
      resumeHostRef.current = null
      if ((resumeHost || (!host && state.isPlaying)) && video.paused) {
        // 直播首帧未就绪时 play() 会被拒，交给兜底等 canplay 再起播
        if (state.isLive === true) {
          ensureLivePlaying(video)
        } else {
          void safePlay(video)
        }
      } else if (!host && !state.isPlaying && !video.paused) {
        video.pause()
      }

      const correction = getHeartbeatCorrection(
        video.currentTime,
        state,
        isHostRef.current
      )
      if (
        !isHostRef.current &&
        correction.playbackRate !== null &&
        video.playbackRate !== correction.playbackRate
      ) {
        video.playbackRate = correction.playbackRate
      }

      // 卡死自愈：房主在播而本地进度 15s 零推进时重载，30s 冷却防频繁重建
      // 暂停 / seeking / 重载中刷新计时，恢复后重新计数
      if ((host || state.isPlaying) && !video.paused && !video.seeking) {
        const watch = stallWatchRef.current
        const now = Date.now()
        if (Math.abs(video.currentTime - watch.lastTime) > 0.05) {
          watch.lastTime = video.currentTime
          watch.lastAdvancedAt = now
        }
        if (
          watch.lastAdvancedAt > 0 &&
          now - watch.lastAdvancedAt > 15000 &&
          now - watch.lastReloadAt > 30000 &&
          !isReloadingRef.current
        ) {
          watch.lastReloadAt = now
          watch.lastAdvancedAt = now
          console.warn(
            '[useServerHeartbeat] 房主播放中但本地进度 15s 无推进，自动重载视频自愈'
          )
          void reloadVideo(video)
          return
        }
      } else {
        stallWatchRef.current.lastTime = video.currentTime
        stallWatchRef.current.lastAdvancedAt = Date.now()
      }

      if (!correction.seek) return
      void executeSeek({
        video,
        targetTime: state.currentTime,
        state,
        seekTo,
        suppressEventsRef,
        isReloadingRef,
        onSeekFailed: reloadVideo,
      }).then((didSeek) => {
        // 未触发 MSE seek 时执行普通 seek
        if (!didSeek && !isHostRef.current && videoRef.current === video) {
          suppressEventsRef.current = true
          try {
            video.currentTime = state.currentTime
          } catch {
            // ignore
          }
          suppressEventsRef.current = false
        }
      })
    },
    [
      videoRef,
      suppressEventsRef,
      setWatchTogether,
      seekTo,
      reloadVideo,
      isHostRef,
    ]
  )

  useEffect(() => {
    if (!socket) return

    // 只监听 sync-heartbeat（source='server'）：后端同时双发，绑两个事件会重复处理
    const handleSyncHeartbeat = (payload: SyncHeartbeatPayload) => {
      if (payload.source === 'server' && payload.state) {
        // hostOnline 覆盖离线标记，处理观众在 host-disconnected 之后加入 / 刷新 / 重连
        // 房主端仍订阅在线状态和卡死检测，避免旧样本反向覆盖本地操作。
        if (payload.hostOnline === false && !hostOfflineRef.current) {
          hostOfflineRef.current = true
          hostLeftNotifiedRef.current = false
          useRoomStore.getState().setHostOffline(true)
          if (!isHostRef.current) {
            message.info(
              t(
                payload.hostless
                  ? '房主已离开，正在跟随服务器进度播放'
                  : '房主暂时离线，正在跟随服务器进度播放'
              )
            )
          }
        } else if (payload.hostOnline === true && hostOfflineRef.current) {
          hostOfflineRef.current = false
          hostLeftNotifiedRef.current = false
          urlExpiredRef.current = false
          reconnectTransitionRef.current = !isHostRef.current
          useRoomStore.getState().setHostOffline(false)
        }
        handleServerHeartbeat({ roomId: '', state: payload.state })
      }
    }
    // 控制指令先于落库广播。两端时间可能不同，只比较服务器发出的时间戳。
    latestAnchorRef.current = 0
    const handleControl = ({ serverTs }: ControlPayload) => {
      if (isHostRef.current) return
      if (reconnectSyncTimerRef.current)
        clearTimeout(reconnectSyncTimerRef.current)
      if (serverTs !== undefined && Number.isFinite(serverTs)) {
        latestAnchorRef.current = Math.max(latestAnchorRef.current, serverTs)
      }
    }
    const handleDisconnect = () => {
      const video = videoRef.current
      resumeHostRef.current =
        isHostRef.current &&
        video &&
        watchTogetherRef.current.isPlaying &&
        !wasUserPaused(video)
          ? video
          : null
    }
    socket.on('disconnect', handleDisconnect)
    socket.on(SOCKET_EVENT.CONTROL, handleControl)
    socket.on(SOCKET_EVENT.SYNC_HEARTBEAT, handleSyncHeartbeat)

    return () => {
      socket.off('disconnect', handleDisconnect)
      socket.off(SOCKET_EVENT.CONTROL, handleControl)
      socket.off(SOCKET_EVENT.SYNC_HEARTBEAT, handleSyncHeartbeat)
    }
  }, [socket, roomId, videoRef, isHostRef, handleServerHeartbeat])

  // 自检每 10s 上报本地状态，服务端比对（±10s 容差），超限由 ack 下发权威进度
  // 用于心跳在 socket 重连 / 抖动期间丢失时自愈，正常容差大于心跳阈值
  useEffect(() => {
    if (!socket || isHostRef.current) return

    const checkInFlightRef = { current: false }
    // ack 可能丢失；无超时会让在途标记永久卡住，自检通道从此静默失效
    let checkTimeout: ReturnType<typeof setTimeout> | null = null
    const clearCheckTimeout = () => {
      if (checkTimeout) {
        clearTimeout(checkTimeout)
        checkTimeout = null
      }
    }

    const intervalId = setInterval(() => {
      const video = videoRef.current
      // 守卫：源未就绪 / 抑制期 / 过期 / seek 中 / 上一查在途
      // 房主离线不再跳过：服务器是唯一时间轴，观众也要持续自检收敛
      if (isHostRef.current) return
      if (!video || !video.currentSrc) return
      if (suppressEventsRef.current) return
      if (urlExpiredRef.current) return
      if (isReloadingRef.current) return
      if (video.seeking) return
      if (checkInFlightRef.current) return
      checkInFlightRef.current = true
      checkTimeout = setTimeout(() => {
        checkInFlightRef.current = false
        checkTimeout = null
      }, 5000)

      socket.emit(
        SOCKET_EVENT.CHECK_STATUS,
        {
          roomId,
          currentTime: video.currentTime,
          isPlaying: !video.paused,
          playbackRate: video.playbackRate,
          clientTs: Date.now(),
        },
        (response: { success: boolean; data?: CheckStatusAckData | null }) => {
          clearCheckTimeout()
          checkInFlightRef.current = false
          if (!response?.success || !response.data?.needsSync) return
          const state = response.data.state
          if (!state) return
          // ack 等待期间可能进入抑制，应用前再校验一次
          if (suppressEventsRef.current) return
          // 复用心跳的校正路径（软同步 / 硬 seek）
          handleServerHeartbeat({ roomId: '', state })
        }
      )
    }, CHECK_STATUS_INTERVAL_MS)

    return () => {
      clearInterval(intervalId)
      clearCheckTimeout()
      checkInFlightRef.current = false
    }
  }, [
    socket,
    isHostRef,
    videoRef,
    suppressEventsRef,
    roomId,
    handleServerHeartbeat,
  ])

  // host-disconnected 仅提示，不暂停播放
  useEffect(() => {
    if (!socket || isHostRef.current) return

    const handleHostDisconnected = () => {
      hostOfflineRef.current = true
      useRoomStore.getState().setHostOffline(true)
      if (hostLeftNotifiedRef.current) return
      hostLeftNotifiedRef.current = true
      message.info(t('房主暂时离线，正在跟随服务器进度播放'))
    }

    // sharer-ready 重置离线标记
    const handleHostReconnect = () => {
      hostOfflineRef.current = false
      hostLeftNotifiedRef.current = false
      urlExpiredRef.current = false
      useRoomStore.getState().setHostOffline(false)
      // 置重连过渡标记，下次心跳判断是否平滑同步
      reconnectTransitionRef.current = true
    }

    socket.on(SOCKET_EVENT.HOST_DISCONNECTED, handleHostDisconnected)
    socket.on('sharer-ready', handleHostReconnect)

    return () => {
      socket.off(SOCKET_EVENT.HOST_DISCONNECTED, handleHostDisconnected)
      socket.off('sharer-ready', handleHostReconnect)
      if (reconnectSyncTimerRef.current) {
        clearTimeout(reconnectSyncTimerRef.current)
      }
    }
  }, [socket, isHostRef])

  // 换源后重置过期标记与 error 签名，避免旧状态误拦截
  useEffect(() => {
    urlExpiredRef.current = false
    lastErrorSignatureRef.current = null
  }, [watchTogether.sourceUrl])

  // URL 过期检测：监听 video error
  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    const handleError = () => {
      if (urlExpiredRef.current) return
      // attach / reload / seek 期间的 transient error 不算 URL 过期
      if (suppressEventsRef.current) return

      const error = video.error
      if (!error) return

      // 同一个 error 不重复处理（MSE/DASH 切换或重试会触发相同 error）
      const signature = `${error.code}-${error.message ?? ''}-${video.currentSrc}`
      if (lastErrorSignatureRef.current === signature) return
      lastErrorSignatureRef.current = signature

      const currentState = watchTogetherRef.current
      if (
        hostOfflineRef.current &&
        isVideoSourceExpired(currentState.sourceUrl, error, video)
      ) {
        urlExpiredRef.current = true
        if (!video.paused) video.pause()
        message.warning(t('视频源已过期，等待房主重连'))
      }
    }

    video.addEventListener('error', handleError)
    return () => {
      video.removeEventListener('error', handleError)
    }
  }, [videoRef, suppressEventsRef])
}
