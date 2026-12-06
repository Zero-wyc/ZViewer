import { useEffect, useRef } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { message } from '@/components/ui/message'
import { useRoomStore } from '@/store/roomStore'
import type { WatchTogetherState, StatePayload, ControlPayload } from '../types'
import { SOCKET_EVENT } from '../constants'
import { safePlay } from '../safePlay'
import { ensureLivePlaying } from '../live-start'
import { executeSeek, restoreStateSnapshot } from '../services'
import type { SeekToResult } from '../services'
import {
  fetchBlobsForBufferMode,
  DownloadError,
  UrlExpiredError,
  DownloadAbortedError,
} from '@/modules/player/services/buffer-mode'
import { t } from '@/i18n'

export interface UseViewerStateSyncOptions {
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
  /** seek 到目标时间（MSE 流不重建 MediaSource，由 useVideoSource 提供） */
  seekTo: (video: HTMLVideoElement, targetTime: number) => Promise<SeekToResult>
  /** MSE seek 失败时调用（如 video.error），用 forceReload 重新加载 */
  reloadVideo: (video: HTMLVideoElement) => Promise<void>
  /** 已应用 sourceUrl 的共享 ref，避免同 sourceUrl 被误判为源变化而重复 attach */
  lastAppliedSourceUrlRef: MutableRefObject<string | null>
}

export type UseViewerStateSyncReturn = void

/**
 * 观众状态同步：接收房主的 watch-together-state 与 watch-together-control 并应用到 video
 * 按字段分离同步（源变化才重挂载，isPlaying/rate 各自判断），避免每次 state 都打断播放
 * 进度校正交给 useServerHeartbeat；房主 forceSync（payload 无 diff）时强制应用 currentTime
 * sourceUrl 变化用 isApplyingRef 加 pendingStateRef 串行，MSE seek 用 isReloadingRef 防并发
 */
export function useViewerStateSync({
  roomId,
  isHostRef,
  videoRef,
  suppressEventsRef,
  setWatchTogether,
  applySourceToVideo,
  seekTo,
  reloadVideo,
  lastAppliedSourceUrlRef,
}: UseViewerStateSyncOptions): UseViewerStateSyncReturn {
  const { socket } = useSocket()

  // handleState 串行化：一次只应用一个 state
  const isApplyingRef = useRef(false)
  const pendingStateRef = useRef<WatchTogetherState | null>(null)
  // seek 并发锁：防止 executeSeek 期间重复触发
  const isReloadingRef = useRef(false)
  // 上次应用的 isPlaying，用于判断是否需要 play/pause
  const lastAppliedIsPlayingRef = useRef<boolean | null>(null)
  // 上次应用的 playbackRate，用于判断是否需要设置 playbackRate
  const lastAppliedPlaybackRateRef = useRef<number | null>(null)
  // 缓冲模式：下载取消器，新 source 到来时取消未完成下载避免竞态
  const downloadAbortRef = useRef<AbortController | null>(null)
  // 最近收到的广播序号，跳号说明 socket 重连窗口丢了广播，需主动请求全量状态
  const lastSeqRef = useRef(0)

  useEffect(() => {
    if (!socket || isHostRef.current) return

    /**
     * 按字段分离同步，避免不必要的操作打断播放
     * @param isSourceChange sourceUrl 变化时需 applySourceToVideo
     */
    const applyStateChanges = async (
      state: WatchTogetherState,
      isSourceChange: boolean,
      force = false
    ) => {
      const video = videoRef.current
      if (!video) return

      // sourceUrl 变化 → applySourceToVideo（含完整同步）
      if (isSourceChange) {
        // 缓冲模式：先把完整 m4s 下载到 IndexedDB 再用 blob URL 播放，避开 B站 URL 过期与网络波动
        let blobs: { videoBlob: Blob; audioBlob: Blob } | undefined
        if (state.bufferMode) {
          // 取消上一个未完成的下载（切换影片时常见竞态）
          if (downloadAbortRef.current) {
            downloadAbortRef.current.abort()
          }
          const controller = new AbortController()
          downloadAbortRef.current = controller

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
              signal: controller.signal,
            })
            blobs = { videoBlob: result.videoBlob, audioBlob: result.audioBlob }
          } catch (err) {
            if (err instanceof DownloadAbortedError) {
              console.log('[useViewerStateSync] 缓冲下载已取消')
            } else if (err instanceof UrlExpiredError) {
              message.error(t('B站 URL 已过期，请等待房主重新解析'))
            } else if (err instanceof DownloadError) {
              message.error(
                t('缓冲下载失败: {{message}}', { message: err.message })
              )
            } else {
              console.error('[useViewerStateSync] 缓冲下载失败:', err)
              message.error(t('缓冲下载失败，请等待房主重新广播'))
            }
            // 缓冲失败不应用源（半成品会黑屏），释放状态等房主重新广播
            setBufferProgress(null)
            downloadAbortRef.current = null
            // 标记 sourceUrl 已处理（避免下次同 source 再触发），等房主重新广播
            lastAppliedSourceUrlRef.current = state.sourceUrl
            return
          } finally {
            if (downloadAbortRef.current === controller) {
              downloadAbortRef.current = null
            }
          }
          // 下载完成，清空进度覆盖层
          useRoomStore.getState().setBufferProgress(null)
        }

        // 传 state.currentTime 作 startTime，DASH 引擎从对应字节位置开始下载
        // 直播源无进度概念，始终从直播边缘起播
        await applySourceToVideo(
          video,
          state,
          state.isLive === true ? undefined : state.currentTime || undefined,
          blobs
        )
        // applySourceToVideo 后视频元素可能已替换，重新获取
        const currentVideo = videoRef.current
        if (!currentVideo) return

        // 源变化时完整同步所有字段（直播源只同步播放状态，不 seek）
        if (state.currentTime > 0 && state.isLive !== true) {
          try {
            currentVideo.currentTime = state.currentTime
          } catch {
            // ignore
          }
        }
        if (
          state.isLive !== true &&
          state.playbackRate > 0 &&
          currentVideo.playbackRate !== state.playbackRate
        ) {
          currentVideo.playbackRate = state.playbackRate
        }
        if (state.isPlaying && currentVideo.paused) {
          // 直播 attach 完往往还没首帧，play() 会被拒；交给兜底等 canplay 再起播
          if (state.isLive === true) {
            ensureLivePlaying(currentVideo)
          } else {
            void safePlay(currentVideo)
          }
        } else if (!state.isPlaying && !currentVideo.paused) {
          currentVideo.pause()
        }

        lastAppliedSourceUrlRef.current = state.sourceUrl
        lastAppliedIsPlayingRef.current = state.isPlaying
        if (state.playbackRate > 0) {
          lastAppliedPlaybackRateRef.current = state.playbackRate
        }
        return
      }

      // 非 sourceUrl 变化：按字段分离同步
      // isPlaying 变化 → play/pause（forceSync 时跳过增量缓存直接应用）
      if (force || lastAppliedIsPlayingRef.current !== state.isPlaying) {
        if (state.isPlaying && video.paused) {
          if (state.isLive === true) {
            ensureLivePlaying(video)
          } else {
            void safePlay(video)
          }
        } else if (!state.isPlaying && !video.paused) {
          video.pause()
        }
        lastAppliedIsPlayingRef.current = state.isPlaying
      }

      // playbackRate 变化 → 设置 playbackRate
      if (
        force ||
        lastAppliedPlaybackRateRef.current === null ||
        Math.abs(
          (lastAppliedPlaybackRateRef.current as number) - state.playbackRate
        ) > 0.01
      ) {
        if (state.playbackRate > 0) {
          if (video.playbackRate !== state.playbackRate) {
            video.playbackRate = state.playbackRate
          }
          lastAppliedPlaybackRateRef.current = state.playbackRate
        }
      }

      // currentTime 常规广播不单独设置（由服务器心跳校正）
      // forceSync（房主「同步进度」按钮）时硬校正：MSE seek 失败经 onSeekFailed 重建引擎
      if (force && state.currentTime > 0 && state.isLive !== true) {
        const timeDiff = Math.abs(video.currentTime - state.currentTime)
        if (timeDiff > 0.5) {
          void executeSeek({
            video,
            targetTime: state.currentTime,
            state,
            seekTo,
            suppressEventsRef,
            isReloadingRef,
            onSeekFailed: reloadVideo,
          }).then((didSeek) => {
            // 非 MSE 流 / 目标已在缓冲内：普通 seek 即可
            if (!didSeek) {
              suppressEventsRef.current = true
              try {
                video.currentTime = state.currentTime
              } catch {
                // ignore
              }
              suppressEventsRef.current = false
            }
          })
        }
      }
    }

    const handleState = (payload: StatePayload) => {
      // 跳号说明丢了中间广播（socket 重连），按完整 state 应用并请求最新状态
      if (typeof payload.seq === 'number' && payload.seq > 0) {
        const lastSeq = lastSeqRef.current
        if (lastSeq > 0 && payload.seq > lastSeq + 1) {
          socket?.emit(SOCKET_EVENT.REQUEST_STATE, { roomId })
        }
        lastSeqRef.current = payload.seq
      }

      // state 始终是完整快照；diff 无法表达 JSON 传输中被省略的 undefined
      // 例如 B站 → Kazumi 时旧 audioUrl 必须清空，否则 HLS 会误入 DASH 引擎
      // diff 缺失 = forceSync（broadcastState 恒带 diff，仅 forceSync 不带），观众做强制应用
      const isForceSync = payload.diff === undefined
      const previous = useRoomStore.getState().watchTogether
      const state = restoreStateSnapshot(previous, payload.state)

      // 引擎门控（playsvideoEnabled）与直播线路（liveDirect）变化也要重挂载，URL 不变但引擎或线路已不同
      // 旧房主上报可能缺 playsvideoEnabled，按缺省开启归一化后再比
      const isSourceChange =
        lastAppliedSourceUrlRef.current !== state.sourceUrl ||
        previous.noProxyFallback !== state.noProxyFallback ||
        (previous.liveDirect === true) !== (state.liveDirect === true) ||
        (previous.playsvideoEnabled !== false) !==
          (state.playsvideoEnabled !== false)
      setWatchTogether(state)

      const processState = async (s: WatchTogetherState, force = false) => {
        isApplyingRef.current = true
        try {
          await applyStateChanges(s, isSourceChange, force)
        } catch (err: unknown) {
          console.error('[useViewerStateSync] applyStateChanges failed:', err)
          message.error(
            err instanceof Error ? err.message : t('视频源加载失败')
          )
        } finally {
          isApplyingRef.current = false
        }
      }

      const drain = async () => {
        // 持续消费 pendingStateRef，直到清空
        while (pendingStateRef.current) {
          const next = pendingStateRef.current
          pendingStateRef.current = null
          await processState(next)
        }
        // 释放 drain 启动者获取的那一次抑制
        suppressEventsRef.current = false
      }

      // 抑制计数只在确定成为处理者时 +1，由处理完成点释放
      // 入口无条件 +1 会让 pending 提前 return 后计数悬挂，心跳校正被永久拦截（房主跳转后观众不再跟随）

      // 串行化：上一次 apply 未完成时只缓存最新 state
      if (isSourceChange) {
        pendingStateRef.current = state
        if (isApplyingRef.current) return
        // 成为 drain 启动者：获取抑制，drain 结束时统一释放
        suppressEventsRef.current = true
        void drain()
        return
      }

      // 非 sourceUrl 变化：直接同步，各自 acquire/release 配对
      suppressEventsRef.current = true
      void processState(state, isForceSync).then(() => {
        suppressEventsRef.current = false
      })
    }

    const handleControl = (payload: ControlPayload) => {
      const video = videoRef.current
      if (!video) return

      // seek 到未缓冲区域：交给 executeSeek 处理（内部管理锁 + suppressEventsRef）
      if (payload.action === 'seek' && typeof payload.value === 'number') {
        const targetTime = payload.value
        const state = useRoomStore.getState().watchTogether
        void executeSeek({
          video,
          targetTime,
          state,
          seekTo,
          suppressEventsRef,
          isReloadingRef,
          onSeekFailed: reloadVideo,
        }).then((didSeek) => {
          // 未触发 MSE seek 时执行普通 seek
          if (!didSeek) {
            suppressEventsRef.current = true
            video.currentTime = targetTime
            suppressEventsRef.current = false
          }
        })
        return
      }

      // 普通控制：使用 suppressEventsRef 包围，防止本地事件回环
      suppressEventsRef.current = true
      switch (payload.action) {
        case 'play':
          void safePlay(video)
          lastAppliedIsPlayingRef.current = true
          break
        case 'pause':
          video.pause()
          lastAppliedIsPlayingRef.current = false
          break
        case 'rate':
          if (typeof payload.value === 'number' && payload.value > 0) {
            video.playbackRate = payload.value
            lastAppliedPlaybackRateRef.current = payload.value
          }
          break
      }
      suppressEventsRef.current = false
    }

    socket.on(SOCKET_EVENT.STATE, handleState)
    socket.on(SOCKET_EVENT.CONTROL, handleControl)

    // 初始状态请求由 usePlaybackStateRequest 通过 ack 直接获取（不在此处重复 emit）

    return () => {
      socket.off(SOCKET_EVENT.STATE, handleState)
      socket.off(SOCKET_EVENT.CONTROL, handleControl)
    }
  }, [
    socket,
    roomId,
    videoRef,
    setWatchTogether,
    applySourceToVideo,
    seekTo,
    reloadVideo,
    suppressEventsRef,
    isHostRef,
    lastAppliedSourceUrlRef,
  ])
}
