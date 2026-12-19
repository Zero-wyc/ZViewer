/**
 * 观众加入或房主重连时请求播放状态：REQUEST_STATE 的 ack 直接返回服务端推算的状态
 * 房主离线时观众仍可获取状态，且少一次 socket 往返
 */
import { useEffect, useRef } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { message } from '@/components/ui/message'
import { useRoomStore } from '@/store/roomStore'
import type { WatchTogetherState } from '@/modules/sync-playback/types'
import { SOCKET_EVENT } from '@/modules/sync-playback/constants'
import { seekToResumeTime } from '@/modules/sync-playback/services'
import { safePlay } from '@/modules/sync-playback/safePlay'
import { ensureLivePlaying } from '@/modules/sync-playback/live-start'
import { restoreStateSnapshot } from '@/modules/sync-playback/services/state-merge'
import type { RequestStateAckData } from '../types'
import {
  fetchBlobsForBufferMode,
  DownloadError,
  UrlExpiredError,
  DownloadAbortedError,
} from '@/modules/player/services/buffer-mode'
import { t } from '@/i18n'

export interface UsePlaybackStateRequestOptions {
  roomId: string
  isHostRef: MutableRefObject<boolean>
  videoRef: RefObject<HTMLVideoElement | null>
  suppressEventsRef: MutableRefObject<boolean>
  setWatchTogether: (state: WatchTogetherState) => void
  applySourceToVideo: (
    video: HTMLVideoElement,
    state: WatchTogetherState,
    startTime?: number,
    blobs?: { videoBlob: Blob; audioBlob: Blob }
  ) => Promise<void>
  /**
   * 已应用的 sourceUrl 共享 ref（useViewerSync 与 useViewerStateSync 共用）
   * attach 前写入，避免同源 state 再次触发 applySourceToVideo 覆盖 blob 源
   */
  lastAppliedSourceUrlRef: MutableRefObject<string | null>
  /** 观众应用代际（与 useViewerStateSync 共用），被更新 state 取代的异步流程需静默退出 */
  applyTokenRef: MutableRefObject<number>
}

export type UsePlaybackStateRequestReturn = void

export function usePlaybackStateRequest({
  roomId,
  isHostRef,
  videoRef,
  suppressEventsRef,
  setWatchTogether,
  applySourceToVideo,
  lastAppliedSourceUrlRef,
  applyTokenRef,
}: UsePlaybackStateRequestOptions): UsePlaybackStateRequestReturn {
  const { socket } = useSocket()
  const requestedRef = useRef(false)
  // 服务器暂无状态时的重试，房主可能刚开始播放
  const retryCountRef = useRef(0)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 缓冲下载取消控制器：卸载、换房或重连重请求时中断下载
  const downloadAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!socket || isHostRef.current) return
    if (requestedRef.current) return
    requestedRef.current = true

    const requestState = () => {
      // 清掉上一次尚未完成的重试计时器，避免重连后重复请求叠加
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
      // 请求发出时的应用代际：等待 ack 期间若有 watch-together-state 到达并应用，
      // 说明已有更新快照，旧 ack 不能再覆盖
      const requestToken = applyTokenRef.current
      socket.emit(
        SOCKET_EVENT.REQUEST_STATE,
        { roomId },
        (response: {
          success: boolean
          data?: RequestStateAckData | null
          message?: string
        }) => {
          if (applyTokenRef.current !== requestToken) return
          if (!response.success || !response.data?.state) {
            // 服务器暂无状态，短间隔重试
            if (retryCountRef.current < 10) {
              retryCountRef.current += 1
              retryTimerRef.current = setTimeout(requestState, 1500)
            }
            return
          }

          retryCountRef.current = 10

          const state = restoreStateSnapshot(
            useRoomStore.getState().watchTogether,
            response.data.state
          )

          // hostOnline=false 时进入自主控制：房主离线后「向房主申请暂停」是死路，
          // 心跳还会用 isPlaying=true 把暂停拉回播放
          if (response.data.hostOnline === false) {
            useRoomStore.getState().setHostOffline(true)
          } else if (response.data.hostOnline === true) {
            useRoomStore.getState().setHostOffline(false)
          }

          // 重试期间可能已由房主广播应用同一份完整状态，跳过重复 attach
          const currentState = useRoomStore.getState().watchTogether
          if (
            lastAppliedSourceUrlRef.current === state.sourceUrl &&
            currentState.noProxyFallback === state.noProxyFallback &&
            currentState.audioUrl === state.audioUrl &&
            currentState.format === state.format &&
            currentState.videoCodec === state.videoCodec &&
            currentState.audioCodec === state.audioCodec &&
            (currentState.isLive === true) === (state.isLive === true) &&
            (currentState.playsvideoEnabled !== false) ===
              (state.playsvideoEnabled !== false)
          ) {
            return
          }
          const video = videoRef.current
          if (!video) return

          // 进入统一应用代际：之后到达的 watch-together-state 会让本次尾部操作自动失效
          const token = ++applyTokenRef.current
          const isCurrent = () => applyTokenRef.current === token

          // 中断上一次未完成的缓冲下载，避免旧请求与新请求争夺同一个 abort ref
          downloadAbortRef.current?.abort()
          const downloadController = new AbortController()
          downloadAbortRef.current = downloadController

          // attach 前先标记 sourceUrl，关掉 useViewerStateSync 的并发 attach 窗口
          // 失败时回滚标记
          const previousAppliedUrl = lastAppliedSourceUrlRef.current
          lastAppliedSourceUrlRef.current = state.sourceUrl

          suppressEventsRef.current = true
          setWatchTogether(state)

          /** 缓冲模式：先下载 m4s 到 IndexedDB 再 attach */
          const fetchBlobsIfNeeded = async (): Promise<
            { videoBlob: Blob; audioBlob: Blob } | undefined
          > => {
            if (!state.bufferMode) return undefined
            const setBufferProgress = useRoomStore.getState().setBufferProgress
            setBufferProgress({
              downloaded: 0,
              total: 1,
              title: state.previewTitle || t('当前视频'),
            })
            try {
              const result = await fetchBlobsForBufferMode({
                state,
                title: state.previewTitle,
                onProgress: (p) => setBufferProgress(p),
                signal: downloadController.signal,
              })
              return {
                videoBlob: result.videoBlob,
                audioBlob: result.audioBlob,
              }
            } catch (err) {
              // 已被更新 state 接管：静默退出，不提示也不动已应用标记
              if (!isCurrent()) return null
              if (err instanceof DownloadAbortedError) {
                console.log('[usePlaybackStateRequest] 缓冲下载已取消')
              } else if (err instanceof UrlExpiredError) {
                message.error(t('B站 URL 已过期，请等待房主重新解析'))
              } else if (err instanceof DownloadError) {
                message.error(
                  t('缓冲下载失败: {{message}}', { message: err.message })
                )
              } else {
                console.error('[usePlaybackStateRequest] 缓冲下载失败:', err)
                message.error(t('缓冲下载失败，请等待房主重新广播'))
              }
              return null // 区分 undefined（不需要缓冲）和 null（缓冲失败）
            } finally {
              if (isCurrent()) {
                useRoomStore.getState().setBufferProgress(null)
              }
            }
          }

          void (async () => {
            // 抑制必须与申请配对释放：早退分支（元素被替换、缓冲失败）漏掉会让
            // 服务器心跳被永久跳过，观众停在暂停态只能等房主按一次播放
            try {
              const blobs = await fetchBlobsIfNeeded()
              // 代际已过期：交给更新的 state 流程，不再恢复旧源/旧进度
              if (!isCurrent()) return
              if (blobs === null) {
                lastAppliedSourceUrlRef.current = previousAppliedUrl
                return
              }
              // 直播源没有进度概念，始终从直播边缘起播：房主的 currentTime 是
              // 他自己的 MSE 时间轴位置，拿去 seek 会落到窗口外把播放器卡死
              const isLive = state.isLive === true
              const startTime =
                !isLive && state.currentTime > 0 ? state.currentTime : undefined
              await applySourceToVideo(
                video,
                state,
                startTime,
                blobs ?? undefined
              )
              // attach 等待期间已有更新 state 接管：不动新源的进度与播放意图
              if (!isCurrent()) return
              const currentVideo = videoRef.current
              if (!currentVideo) return

              if (!isLive) {
                if (state.currentTime > 0) {
                  // attach 刚完成时 seekable 可能还没覆盖目标，直接写会被丢弃；
                  // 这里等就绪后写并回读校验，否则观众一进房就从头开始
                  const seeked = await seekToResumeTime(
                    currentVideo,
                    state.currentTime
                  )
                  if (!isCurrent()) return
                  if (!seeked) {
                    console.warn(
                      '[usePlaybackStateRequest] 恢复进度定位失败:',
                      state.currentTime
                    )
                  }
                }
                if (
                  state.playbackRate > 0 &&
                  currentVideo.playbackRate !== state.playbackRate
                ) {
                  currentVideo.playbackRate = state.playbackRate
                }
              }

              if (state.isPlaying && currentVideo.paused) {
                if (isLive) {
                  ensureLivePlaying(currentVideo)
                } else {
                  void safePlay(currentVideo)
                }
              } else if (!state.isPlaying && !currentVideo.paused) {
                currentVideo.pause()
              }
            } finally {
              suppressEventsRef.current = false
            }
          })().catch((err: unknown) => {
            // 已过期的失败不提示、不回滚（新流程已接管 sourceUrl 标记）
            if (!isCurrent()) return
            console.error('[usePlaybackStateRequest] 恢复状态失败:', err)
            lastAppliedSourceUrlRef.current = previousAppliedUrl
            message.error(
              err instanceof Error ? err.message : t('状态恢复失败')
            )
          })
        }
      )
    }

    // socket 重连后重新拉取一次最新状态：断线期间可能错过广播，requestedRef 不能永久锁死
    let hasConnected = socket.connected
    const handleConnect = () => {
      if (isHostRef.current) return
      if (!hasConnected) {
        hasConnected = true
        return
      }
      if (!requestedRef.current) return
      requestedRef.current = false
      retryCountRef.current = 0
      requestState()
    }

    socket.on('connect', handleConnect)
    requestState()

    return () => {
      socket.off('connect', handleConnect)
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
      downloadAbortRef.current?.abort()
      downloadAbortRef.current = null
      // 房间/连接变化后重新挂载该 effect 时要能重新请求
      requestedRef.current = false
      retryCountRef.current = 0
    }
  }, [
    socket,
    roomId,
    isHostRef,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
    applySourceToVideo,
    lastAppliedSourceUrlRef,
    applyTokenRef,
  ])
}
