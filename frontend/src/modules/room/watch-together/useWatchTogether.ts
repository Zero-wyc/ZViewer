import { useEffect, useRef, useCallback, useState } from 'react'
import { formatDuration } from '@/lib/utils'
import {
  ROOM_MEDIA_TEARDOWN_EVENT,
  type RoomMediaTeardownDetail,
} from '@/lib/mediaTeardown'
import { useShallow } from 'zustand/react/shallow'
import { useSocket } from '@/hooks/useSocket'
import { message } from '@/components/ui/message'
import {
  useRoomStore,
  type WatchTogetherState,
  type MovieDto,
  type Movie,
  type PreviewPlayRequest,
  mapDtoToMovie,
} from '@/store/roomStore'
import { type QualityOption } from '@/modules/movie-source/resolveSource'
import { useBilibiliQuality } from '@/modules/bilibili/useBilibiliQuality'
import { getBilibiliParseOptions } from '@/modules/bilibili/parseOptions'
import { extractLiveRoomId } from '@/modules/bilibili/live'
import {
  useHostSync,
  useViewerSync,
  useTrackSync,
  useVideoSource,
  seekToResumeTime,
  SOCKET_EVENT,
  safePlay,
} from '@/modules/sync-playback'
import { wasUserPaused } from '@/modules/player/services/pause-intent'
import { isBilibiliUrlExpiring } from '@/modules/playback-memory/services/url-expiry'
import {
  createSuppressRef,
  resetSuppression,
} from '@/modules/sync-playback/suppression'
import { type MediaFormat } from '@/lib/mediaFormat'
import {
  resolveMovieSource,
  resolveBilibiliOnline,
  getEffectivePreferMp4,
  type ResolvedMovieSource,
} from '@/modules/movie-source/resolver'
import type { ResolvedSource } from '@/modules/bilibili/types'
import {
  fetchBlobsForBufferMode,
  DownloadError,
  UrlExpiredError,
  DownloadAbortedError,
} from '@/modules/player/services/buffer-mode'
import { t as translate } from '@/i18n'

export type SourceType =
  'url' | 'webdav' | 'ftp' | 'openlist' | 'smb' | 'bilibili' | string

export type { QualityOption }

// 换源可能把元素重置为 1 倍速，房主不能依赖下一次心跳恢复倍速。
function restorePlaybackRate(video: HTMLVideoElement, rate: number) {
  const target = rate > 0 ? Math.round(rate * 1000) / 1000 : rate
  if (target > 0 && video.playbackRate !== target) {
    video.playbackRate = target
  }
}

// attach 期间用户可能已手动改倍速（store 实时更新），恢复倍速优先读最新 store，避免旧闭包把新倍速跳回去
function latestPlaybackRate(fallback: number): number {
  const storeRate = useRoomStore.getState().watchTogether.playbackRate
  return storeRate > 0 ? storeRate : fallback
}

interface UseWatchTogetherOptions {
  roomId: string
  isHost: boolean
  videoRef: React.RefObject<HTMLVideoElement | null>
  /** 恢复的播放状态：loadMovie 完成后按 id 匹配并设时间、强制暂停 */
  initialPlayback?: {
    currentTime: number
    isPlaying: boolean
    playbackRate: number
    duration?: number
    sourceUrl?: string
    sourceType?: string
    audioUrl?: string
    format?: MediaFormat
    videoCodec?: string
    audioCodec?: string
    cid?: number
    currentQn?: number
    acceptQuality?: QualityOption[]
    currentMovieId?: number
    headers?: Record<string, string>
    updatedAt: number
  } | null
}

/**
 * 一起看聚合 hook：useVideoSource + useSyncPlayback，加清晰度、影片列表、恢复进度。
 * 源解析决策在 movie-source-resolver.ts，loadMovie 只做编排
 */
export function useWatchTogether({
  roomId,
  isHost,
  videoRef,
  initialPlayback,
}: UseWatchTogetherOptions) {
  const { socket } = useSocket()
  // useShallow 浅比较，避免无关字段变化触发重渲染
  const {
    watchTogether,
    setWatchTogether,
    movies,
    currentMovieId,
    setMovies,
    setCurrentMovieId,
    fetchMovies,
    pendingQualityChange,
    setPendingQualityChange,
    pendingPreviewPlay,
    setPendingPreviewPlay,
    pendingReloadBilibili,
    pendingViewerSourceReload,
    pendingMovieSourceReload,
    setBufferProgress,
  } = useRoomStore(
    useShallow((s) => ({
      watchTogether: s.watchTogether,
      setWatchTogether: s.setWatchTogether,
      movies: s.movies,
      currentMovieId: s.currentMovieId,
      setMovies: s.setMovies,
      setCurrentMovieId: s.setCurrentMovieId,
      fetchMovies: s.fetchMovies,
      pendingQualityChange: s.pendingQualityChange,
      setPendingQualityChange: s.setPendingQualityChange,
      pendingPreviewPlay: s.pendingPreviewPlay,
      setPendingPreviewPlay: s.setPendingPreviewPlay,
      pendingReloadBilibili: s.pendingReloadBilibili,
      pendingViewerSourceReload: s.pendingViewerSourceReload,
      pendingMovieSourceReload: s.pendingMovieSourceReload,
      setBufferProgress: s.setBufferProgress,
    }))
  )
  const isHostRef = useRef(isHost)
  // 事件抑制用计数式：多流程重叠时各自释放，不会误伤其他进行中的流程。
  // useState 惰性初始化保证 ref 跨渲染稳定，且不在渲染期读写
  const [suppressEventsRef] = useState(createSuppressRef)
  const lastLoadedMovieRef = useRef<{
    id: number
    url: string
  } | null>(null)
  // 恢复状态用 ref 暂存，latest ref pattern 保证 loadMovie 读到最新值
  const initialPlaybackRef = useRef(initialPlayback)
  useEffect(() => {
    initialPlaybackRef.current = initialPlayback
  }, [initialPlayback])
  /**
   * 恢复是否已经真正落地。
   * 只有 attach + 定位 + 起播/暂停全部完成才置 true：提前置位会让重入的 loadMovie
   * 掉回普通加载分支，把刚恢复的进度重新归零（房主刷新后停在第 0 秒的主因之一）
   */
  const appliedPlaybackRef = useRef(false)

  // B站 视频解析进度：用于在播放器上显示后台解析过程
  const [isResolving, setIsResolving] = useState(false)

  /** 下载取消器：切换影片时主动取消未完成下载 */
  const downloadAbortRef = useRef<AbortController | null>(null)
  /** 同步当前缓冲模式 key，供观众端 attach 后清理标记 */
  const bufferedKeyRef = useRef<string | null>(null)

  // reloadBilibili 并发重入保护：同一时刻只跑一个，忙时请求记录后补跑
  const isReloadingBilibiliRef = useRef(false)
  // 忙期间的新请求不丢弃，由 finally 补跑最后一次
  const pendingBilibiliRerunRef = useRef<{
    options?: { preferMp4?: boolean }
  } | null>(null)
  // 观众端 CLI 切换的并发重入保护
  const isViewerReloadingRef = useRef(false)
  // 观众端忙时补跑标记
  const pendingViewerRerunRef = useRef(false)

  // 加载代际：旧流程在 await 后发现自己过期就静默放弃，避免慢 A 覆盖快 B
  const loadSeqRef = useRef(0)
  // 实例存活标记：切影片重挂载会销毁旧实例，旧实例的在途加载不能再写全局 store/广播
  const mountedRef = useRef(true)

  // 自动重载治理：上次时间、当前影片连续次数、达上限后的提示标记。
  // 用 ref 保存，effect 重订阅时不归零
  const lastAutoReloadAtRef = useRef(0)
  const autoReloadCountRef = useRef(0)
  const autoReloadNotifiedRef = useRef(false)
  const autoReloadSourceRef = useRef('')
  const autoReloadProgressRef = useRef<number | null>(null)

  // 加载失败信息与重试令牌
  const [loadMovieError, setLoadMovieError] = useState<string | null>(null)
  const [retryToken, setRetryToken] = useState(0)
  /**
   * 失败影片 id 集合：同一影片不再自动重试，避免列表同步频繁触发请求风暴。
   * 手动重试时清空
   */
  const failedLoadMovieIdsRef = useRef<Set<number>>(new Set())
  const retryLoadMovie = useCallback(() => {
    setLoadMovieError(null)
    lastLoadedMovieRef.current = null
    failedLoadMovieIdsRef.current.clear()
    setRetryToken((t) => t + 1)
  }, [])

  useEffect(() => {
    isHostRef.current = isHost
  }, [isHost])

  const {
    applySourceToVideo,
    cleanupMedia,
    seekTo,
    reloadVideo,
    attachProgress,
  } = useVideoSource({
    videoRef,
    suppressEventsRef,
    watchTogether,
    isHostRef,
  })

  const { broadcastState, sendControl, forceSync } = useHostSync({
    roomId,
    isHostRef,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
  })

  useViewerSync({
    roomId,
    isHostRef,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
    applySourceToVideo,
    watchTogether,
    seekTo,
    reloadVideo,
  })

  // 弹幕/字幕轨道同步走 track-change 事件
  const {
    broadcastDanmakuTrackChange,
    broadcastSubtitleTrackChange,
    setSubtitleTrackIndex,
    subtitleTrackIndex,
    danmakuTrackId,
    onDanmakuTrackChange,
    onSubtitleTrackChange,
  } = useTrackSync({
    roomId,
    isHostRef,
  })

  /**
   * 缓冲模式：B站 m4s 下载到 IndexedDB，供清晰度切换与影片加载共用。
   * 逻辑委托 buffer-mode service；这里管 AbortController、进度写入与错误提示。
   * @param state 播放状态  @param movie 影片元数据
   */
  const fetchBlobsForBufferModeLocal = useCallback(
    async (
      state: WatchTogetherState,
      movie: Movie
    ): Promise<{ videoBlob: Blob; audioBlob: Blob }> => {
      const controller = new AbortController()
      // 新下载前取消上一个
      downloadAbortRef.current?.abort()
      downloadAbortRef.current = controller

      try {
        setBufferProgress({
          downloaded: 0,
          total: 1,
          title: movie.title || translate('当前视频'),
        })

        const result = await fetchBlobsForBufferMode({
          state,
          bvid: movie.url,
          title: movie.title,
          onProgress: (p) => setBufferProgress(p),
          signal: controller.signal,
        })
        bufferedKeyRef.current = result.cacheKey
        return { videoBlob: result.videoBlob, audioBlob: result.audioBlob }
      } catch (err) {
        if (err instanceof DownloadAbortedError) {
          console.log('[useWatchTogether] 缓冲下载已取消')
        } else if (err instanceof UrlExpiredError) {
          message.error(translate('B站 URL 已过期，请重新解析视频'))
        } else if (err instanceof DownloadError) {
          message.error(
            translate('缓冲下载失败: {{message}}', { message: err.message })
          )
        } else {
          console.error('[useWatchTogether] 缓冲下载失败:', err)
          message.error(translate('缓冲下载失败，请重试'))
        }
        throw err
      } finally {
        // 仅当 ref 仍指向本次 controller 才清理，避免旧下载清掉新任务
        if (downloadAbortRef.current === controller) {
          downloadAbortRef.current = null
          setBufferProgress(null)
        }
      }
    },
    [setBufferProgress]
  )

  // 卸载时取消下载
  useEffect(() => {
    return () => {
      downloadAbortRef.current?.abort()
    }
  }, [])

  // 清晰度切换统一 hook；通过 broadcastState 推送完整 state，缓冲模式注入下载函数
  const quality = useBilibiliQuality({
    videoRef,
    isHostRef,
    suppressEventsRef,
    applySourceToVideo,
    setWatchTogether,
    broadcastState,
    setIsResolving,
    fetchBlobsForBufferMode: fetchBlobsForBufferModeLocal,
    // 实例卸载（切影片重挂载）后旧清晰度切换流程不再写 store/视频
    isStale: () => !mountedRef.current,
  })

  // 监听影片列表与当前影片同步事件
  useEffect(() => {
    if (!socket) return

    const handleMovieList = (payload: {
      roomId?: string
      movies: MovieDto[]
    }) => {
      if (payload.roomId && payload.roomId !== roomId) return
      // movie-list 事件只刷新当前房间影片，避免跨房间残留
      const currentRoomId = useRoomStore.getState().roomId
      const filtered = payload.movies.filter(
        (m) => !m.roomId || m.roomId === currentRoomId
      )
      const selectedMovieId = useRoomStore.getState().currentMovieId
      setMovies(filtered.map(mapDtoToMovie))
      // 恢复时空 current-movie 忽略，但权威列表已不含所选影片即视为删除
      if (
        selectedMovieId != null &&
        !filtered.some((m) => m.id === selectedMovieId)
      ) {
        setCurrentMovieId(null)
      }
    }

    const handleCurrentMovie = (payload: {
      roomId?: string
      movieId: number | null
    }) => {
      if (payload.roomId && payload.roomId !== roomId) return
      // 保留恢复时的旧影片，但接受有权限成员的非空切片
      if (
        isHostRef.current &&
        useRoomStore.getState().currentMovieId &&
        payload.movieId === null
      )
        return
      setCurrentMovieId(payload.movieId)
    }

    // 观众端接收预览源直接播放，不经过影片列表
    const handlePreviewSource = (payload: {
      roomId?: string
      source: PreviewPlayRequest
    }) => {
      if (payload.roomId && payload.roomId !== roomId) return
      if (isHostRef.current) return
      const video = videoRef.current
      if (!video) return

      const { source } = payload
      const newState: WatchTogetherState = {
        sourceUrl: source.url,
        sourceType: source.sourceType || 'anime',
        audioUrl: source.audioUrl,
        format: source.format as MediaFormat | undefined,
        videoCodec: source.videoCodec,
        audioCodec: source.audioCodec,
        isPlaying: true,
        currentTime: 0,
        playbackRate: useRoomStore.getState().watchTogether.playbackRate,
        duration: source.duration ?? 0,
        headers: source.headers,
        playsvideoEnabled: source.playsvideoEnabled !== false,
        noProxyFallback: source.noProxyFallback === true,
        isPreview: true,
        previewTitle: source.title,
      }
      setWatchTogether(newState)
      suppressEventsRef.current = true
      void applySourceToVideo(video, newState)
        .then(() => {
          if (!mountedRef.current) return
          video.currentTime = 0
          if (video.paused) {
            void safePlay(video)
          }
          suppressEventsRef.current = false
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) return
          console.error('[useWatchTogether] 观众端预览源加载失败:', err)
          suppressEventsRef.current = false
          message.error(
            err instanceof Error ? err.message : translate('预览源加载失败')
          )
        })
    }

    socket.on(SOCKET_EVENT.MOVIE_LIST, handleMovieList)
    socket.on(SOCKET_EVENT.CURRENT_MOVIE, handleCurrentMovie)
    socket.on(SOCKET_EVENT.PREVIEW_SOURCE, handlePreviewSource)

    // 进房优先用 REST 加载影片列表
    fetchMovies(roomId).catch((err) => {
      console.error('[useWatchTogether] fetchMovies error:', err)
    })
    socket.emit(SOCKET_EVENT.REQUEST_CURRENT_MOVIE, { roomId })

    // 房主恢复时主动写入 currentMovieId，避免依赖可能丢失的后端事件
    const recovery = initialPlaybackRef.current
    if (
      isHostRef.current &&
      recovery &&
      typeof recovery.currentMovieId === 'number' &&
      !useRoomStore.getState().currentMovieId
    ) {
      setCurrentMovieId(recovery.currentMovieId)
    }

    return () => {
      socket.off(SOCKET_EVENT.MOVIE_LIST, handleMovieList)
      socket.off(SOCKET_EVENT.CURRENT_MOVIE, handleCurrentMovie)
      socket.off(SOCKET_EVENT.PREVIEW_SOURCE, handlePreviewSource)
    }
  }, [
    socket,
    roomId,
    setMovies,
    setCurrentMovieId,
    fetchMovies,
    applySourceToVideo,
    broadcastState,
    sendControl,
    suppressEventsRef,
    videoRef,
    setWatchTogether,
  ])

  // B站 DASH 用后端 acceptQuality；其他源返回空数组由 UI 隐藏选择器
  useEffect(() => {
    quality.syncFromState(watchTogether)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖已按字段列出，无需整个 watchTogether
  }, [
    watchTogether.sourceType,
    watchTogether.format,
    watchTogether.sourceUrl,
    watchTogether.acceptQuality,
    watchTogether.currentQn,
    quality.syncFromState,
  ])

  // 房主切清晰度：重新解析并 attach，保留进度，广播给观众
  const changeQuality = useCallback(
    async (qualityId: number) => {
      if (!isHostRef.current) return
      if (qualityId === quality.currentQuality) return

      const storeState = useRoomStore.getState()
      const movie = storeState.movies.find(
        (m) => m.id === storeState.currentMovieId
      )
      if (!movie?.url) return

      await quality.applyQualityChange(movie, qualityId, {
        broadcast: true,
      })
    },
    [quality]
  )

  // 自引用用 ref 持有：finish 需补跑最新请求，直接引用自身会触发声明前访问。
  // 补跑在 commit 后的异步回调中，无空窗
  const reloadBilibiliRef = useRef<
    (options?: { preferMp4?: boolean }) => Promise<void>
  >(async () => {})
  const reloadBilibili = useCallback(
    async (options?: { preferMp4?: boolean }) => {
      // 并发重入保护：忙时不并发，记录最新 options，最后补跑一次
      if (isReloadingBilibiliRef.current) {
        pendingBilibiliRerunRef.current = { options }
        return
      }
      isReloadingBilibiliRef.current = true

      // 代际号使旧加载过期
      const seq = ++loadSeqRef.current

      /** 统一收尾：释放重入锁并补跑忙期间最新请求 */
      const finish = () => {
        isReloadingBilibiliRef.current = false
        if (pendingBilibiliRerunRef.current) {
          const pending = pendingBilibiliRerunRef.current
          pendingBilibiliRerunRef.current = null
          void reloadBilibiliRef.current(pending.options)
        }
      }

      const video = videoRef.current
      if (!video || !isHostRef.current) {
        finish()
        return
      }

      const state = useRoomStore.getState().watchTogether
      if (state.sourceType !== 'bilibili') {
        finish()
        return
      }

      const storeState = useRoomStore.getState()
      const movie = storeState.movies.find(
        (m) => m.id === storeState.currentMovieId
      )
      if (!movie?.url) {
        finish()
        return
      }

      setIsResolving(true)
      // 新代际重置旧抑制，再重新获取
      resetSuppression(suppressEventsRef)
      suppressEventsRef.current = true

      const preserveTime = video.currentTime
      const shouldPlay =
        !wasUserPaused(video) &&
        (!video.paused || (!!video.error && state.isPlaying))
      const playbackRate = video.playbackRate

      try {
        // 未传 options 时读本地播放模式偏好；CLI 未连接由 getEffectivePreferMp4 回退 MP4
        const resolvedOptions = options ?? {
          preferMp4: getEffectivePreferMp4(movie.id),
          // 用户主动重载：绕过解析缓存
          forceRefresh: true,
        }
        const resolved = await resolveBilibiliOnline(
          movie,
          undefined,
          resolvedOptions
        )
        // 已有新加载则放弃本次结果
        if (!mountedRef.current || loadSeqRef.current !== seq) return

        const newState: WatchTogetherState = {
          ...state,
          currentTime: preserveTime,
          isPlaying: shouldPlay,
          playbackRate,
          sourceUrl: resolved.sourceUrl,
          audioUrl: resolved.audioUrl,
          videoCodec: resolved.videoCodec,
          audioCodec: resolved.audioCodec,
          format: resolved.format,
          // 重新解析可能落到其它分 P：cid 与时长必须跟结果一起更新，
          // 否则控制栏沿用旧时长（如首 P 的两分钟）而画面已是新分 P
          cid: resolved.cid ?? state.cid,
          duration: resolved.duration ?? state.duration,
          currentQn:
            resolved.currentQn ?? quality.currentQuality ?? movie.currentQn,
          acceptQuality: resolved.acceptQuality,
          // 重新评估缓冲模式：DASH + 偏好开启才启用
          bufferMode:
            resolved.format === 'dash' &&
            getBilibiliParseOptions(movie.id).bufferMode === true,
          // 重新解析后更新直播线路，避免继续用旧线路拉到超时
          isLive: resolved.isLive === true,
          liveDirect: resolved.liveDirect === true,
        }
        setWatchTogether(newState)

        // 缓冲模式重新解析后需要重下 blobs
        let blobs: { videoBlob: Blob; audioBlob: Blob } | undefined
        if (newState.bufferMode) {
          try {
            blobs = await fetchBlobsForBufferModeLocal(newState, movie)
          } catch {
            // 缓冲失败已提示，不自动降级，等用户重试；store 回滚到变更前避免下一次广播发失败源
            if (mountedRef.current && loadSeqRef.current === seq) {
              setWatchTogether(state)
            }
            return
          }
        }
        // 下载期间已有新加载则放弃 attach
        if (!mountedRef.current || loadSeqRef.current !== seq) return

        // preserveTime 作为 startTime，从对应字节位置下载，避免大跨度跳转后从头加载
        await applySourceToVideo(video, newState, preserveTime, blobs)
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        video.currentTime = preserveTime
        const restoredRate = latestPlaybackRate(playbackRate)
        restorePlaybackRate(video, restoredRate)
        newState.playbackRate = restoredRate
        if (shouldPlay && !wasUserPaused(video)) {
          void safePlay(video)
        }

        quality.setCurrentQuality(newState.currentQn ?? null)
        quality.setAvailableQualities(newState.acceptQuality ?? [])

        // 同步 movie 的清晰度字段，否则选择器仍用旧列表
        try {
          await useRoomStore.getState().updateMovie(roomId, movie.id, {
            acceptQuality: newState.acceptQuality,
            currentQn: newState.currentQn,
            format: newState.format,
          })
        } catch {
          // 持久化失败不阻塞播放
        }

        if (mountedRef.current && loadSeqRef.current === seq)
          broadcastState(newState)
      } catch (err) {
        // 过期失败不提示，避免覆盖新状态
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        console.error('[useWatchTogether] 重新解析 B站 视频失败:', err)
        message.error(
          err instanceof Error ? err.message : translate('重新解析失败')
        )
        // store 也要回滚：只回退视频源，下一次广播/心跳仍会把失败的新源发出去
        setWatchTogether(state)
        try {
          await applySourceToVideo(video, state, preserveTime)
          if (!mountedRef.current || loadSeqRef.current !== seq) return
          restorePlaybackRate(video, playbackRate)
          if (preserveTime > 0) {
            video.currentTime = preserveTime
          }
          if (shouldPlay) {
            void safePlay(video)
          }
        } catch {
          // 忽略恢复失败
        }
      } finally {
        // 仅最新代际释放抑制，避免旧流程提前释放导致事件泄漏
        if (mountedRef.current && loadSeqRef.current === seq) {
          suppressEventsRef.current = false
        }
        quality.setIsSwitchingQuality(false)
        setIsResolving(false)
        finish()
      }
    },
    [
      videoRef,
      quality,
      applySourceToVideo,
      setWatchTogether,
      broadcastState,
      fetchBlobsForBufferModeLocal,
      roomId,
      suppressEventsRef,
    ]
  )
  // 自引用同步在 commit 后生效，补跑均在异步回调中
  useEffect(() => {
    reloadBilibiliRef.current = reloadBilibili
  }, [reloadBilibili])

  // codec / CDN 偏好变更触发重新解析；计数器 0 表示无请求
  useEffect(() => {
    if (pendingReloadBilibili === 0) return
    const run = async () => {
      await reloadBilibili()
    }
    void run()
    // reloadBilibili 依赖已固定，计数器是唯一触发信号
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingReloadBilibili])

  // 观众切 CLI 等本地设置后重新 attach；B站 源优先走本地 CLI 解析
  useEffect(() => {
    if (pendingViewerSourceReload === 0) return
    const run = async () => {
      if (isHostRef.current) return
      if (isViewerReloadingRef.current) {
        // 上一次仍在执行则记录补跑
        pendingViewerRerunRef.current = true
        return
      }
      isViewerReloadingRef.current = true

      const video = videoRef.current
      if (!video) {
        isViewerReloadingRef.current = false
        return
      }
      const storeState = useRoomStore.getState()
      const state = storeState.watchTogether
      if (!state.sourceUrl) {
        isViewerReloadingRef.current = false
        return
      }

      const movieId = storeState.currentMovieId
      const movie =
        movieId != null
          ? storeState.movies.find((m) => m.id === movieId)
          : undefined
      const cliEnabled =
        movieId != null && getBilibiliParseOptions(movieId).cliEnabled
      const existingOverride = storeState.viewerCliResolvedSource
      const hasOverride = existingOverride?.movieId === movieId

      suppressEventsRef.current = true
      const reloadSeq = ++loadSeqRef.current
      try {
        if (cliEnabled && movie?.url && movie.cid && !hasOverride) {
          // CLI 已连走本地 DASH；未连回退服务器 MP4，解析默认用房主 Cookie
          const resolved = await resolveBilibiliOnline(movie, undefined, {
            preferMp4: getEffectivePreferMp4(movie.id),
            // 多 P 视频按当前分 P 解析
            page: movie.currentPage,
          })
          if (!mountedRef.current || loadSeqRef.current !== reloadSeq) return
          const resolvedSource: ResolvedSource = {
            videoUrl: resolved.sourceUrl,
            audioUrl: resolved.audioUrl,
            videoCodec: resolved.videoCodec,
            audioCodec: resolved.audioCodec,
            duration: resolved.duration,
            format: resolved.format ?? 'mp4',
            cid: resolved.cid,
            currentQn: resolved.currentQn,
            acceptQuality: resolved.acceptQuality,
            title: movie.title,
          }
          storeState.setViewerCliResolvedSource({
            movieId: movie.id,
            resolved: resolvedSource,
          })
        } else if (!cliEnabled) {
          // 关闭 CLI 时清除本地覆盖
          storeState.setViewerCliResolvedSource(null)
        }

        await applySourceToVideo(video, state, video.currentTime)
        if (!mountedRef.current || loadSeqRef.current !== reloadSeq) return
      } catch (err) {
        if (!mountedRef.current || loadSeqRef.current !== reloadSeq) return
        console.error('[useWatchTogether] 观众重新 attach 源失败:', err)
        message.error(
          err instanceof Error ? err.message : translate('本地代理加载失败')
        )
        // 出错回退房主广播源
        try {
          storeState.setViewerCliResolvedSource(null)
          await applySourceToVideo(video, state, video.currentTime)
        } catch {}
      } finally {
        suppressEventsRef.current = false
        isViewerReloadingRef.current = false
        // 执行期间有新请求则补跑一次
        if (pendingViewerRerunRef.current) {
          pendingViewerRerunRef.current = false
          void run()
        }
      }
    }
    void run()
    // applySourceToVideo 是 useCallback，依赖已固定；pendingViewerSourceReload 是触发信号
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingViewerSourceReload])

  // 影片级播放设置变更后重新解析并重挂载，让当前画面即时生效。
  // 服务器中转需重解析取新 URL；浏览器转码需重挂载才会重新选引擎。
  // 重挂载保留当前进度
  useEffect(() => {
    if (pendingMovieSourceReload === 0) return
    const run = async () => {
      if (!isHostRef.current) return
      const video = videoRef.current
      if (!video) return
      const storeState = useRoomStore.getState()
      const movie = storeState.movies.find(
        (m) => m.id === storeState.currentMovieId
      )
      const state = storeState.watchTogether
      if (!movie || !state.sourceUrl) return
      // 只服务非 B站影片
      if (state.sourceType === 'bilibili') return

      const seq = ++loadSeqRef.current
      const preserveTime = video.currentTime
      const shouldPlay = !video.paused
      suppressEventsRef.current = true
      try {
        const resolved = await resolveMovieSource({
          movie,
          sourceType: state.sourceType,
          recovery: null,
        })
        // 解析期间已有新加载则放弃
        if (!mountedRef.current || loadSeqRef.current !== seq) return

        const nextState: WatchTogetherState = {
          ...state,
          sourceUrl: resolved.sourceUrl,
          audioUrl: resolved.audioUrl,
          format: resolved.format,
          videoCodec: resolved.videoCodec,
          audioCodec: resolved.audioCodec,
          duration: resolved.duration,
          currentTime: preserveTime,
          playsvideoEnabled: resolved.playsvideoEnabled !== false,
          noProxyFallback: resolved.noProxyFallback === true,
        }
        setWatchTogether(nextState)
        await applySourceToVideo(video, nextState, preserveTime || undefined)
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        restorePlaybackRate(video, latestPlaybackRate(nextState.playbackRate))
        if (preserveTime > 0) {
          try {
            video.currentTime = preserveTime
          } catch {
            /* ignore */
          }
        }
        if (shouldPlay) {
          void safePlay(video)
        } else if (!video.paused) {
          video.pause()
        }
        broadcastState(nextState)
      } catch (err) {
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        console.error('[useWatchTogether] 应用影片播放设置失败:', err)
        message.error(
          err instanceof Error ? err.message : translate('切换播放设置失败')
        )
        // store 同步回滚到旧状态，避免后续广播/心跳继续带失败的新源
        setWatchTogether(state)
        // 回退到变更前的源，避免半挂载
        try {
          await applySourceToVideo(video, state, preserveTime)
          if (!mountedRef.current || loadSeqRef.current !== seq) return
          restorePlaybackRate(video, state.playbackRate)
          if (preserveTime > 0) video.currentTime = preserveTime
          if (shouldPlay) void safePlay(video)
        } catch {
          /* 忽略恢复失败 */
        }
      } finally {
        if (mountedRef.current && loadSeqRef.current === seq) {
          suppressEventsRef.current = false
        }
      }
    }
    void run()
    // applySourceToVideo / broadcastState 是稳定 useCallback
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingMovieSourceReload])

  // 切影片后清除本地 CLI 清晰度覆盖
  useEffect(() => {
    const override = useRoomStore.getState().viewerCliResolvedSource
    if (override && override.movieId !== currentMovieId) {
      useRoomStore.getState().setViewerCliResolvedSource(null)
    }
  }, [currentMovieId])

  // 清晰度通过 state.currentQn 同步：旧 quality-change 事件后端无转发，已移除。
  // 房主广播完整 state，观众由 syncFromState 自动更新 UI

  // 响应影片列表面板的清晰度切换请求
  useEffect(() => {
    if (!pendingQualityChange) return

    // 立即捕获并清除 pending，避免重渲染导致 effect 重复触发、MSE 冲突
    const pending = pendingQualityChange
    setPendingQualityChange(null)

    const applyPending = async () => {
      const video = videoRef.current
      if (!video) return

      if (pending.movieId !== currentMovieId) return

      const storeState = useRoomStore.getState()
      const movie = storeState.movies.find((m) => m.id === pending.movieId)
      if (!movie) return

      await quality.applyQualityChange(movie, undefined, {
        broadcast: isHostRef.current,
        resolved: pending.resolved,
      })
    }

    void applyPending()
  }, [
    pendingQualityChange,
    currentMovieId,
    quality,
    setPendingQualityChange,
    videoRef,
  ])

  // currentMovieId 变化时仅房主加载；观众按广播 attach，不独立解析
  useEffect(() => {
    if (!currentMovieId) return
    if (!isHostRef.current) return
    const movie = movies.find((m) => m.id === currentMovieId)
    if (!movie) return

    // 列表刷新时不重复加载同一影片
    if (
      lastLoadedMovieRef.current?.id === movie.id &&
      lastLoadedMovieRef.current?.url === movie.url
    ) {
      return
    }

    // 已失败的影片等用户手动重试
    if (failedLoadMovieIdsRef.current.has(movie.id)) return

    const video = videoRef.current
    if (!video) return

    const sourceType: WatchTogetherState['sourceType'] =
      movie.sourceType === 'mp4' ? 'url' : movie.sourceType

    // 新代际使之前所有加载过期
    const seq = ++loadSeqRef.current
    // 重置自动重载治理状态与失败提示
    autoReloadCountRef.current = 0
    autoReloadNotifiedRef.current = false
    setLoadMovieError(null)
    // 新代际全局重置抑制，再由本次加载重新获取
    resetSuppression(suppressEventsRef)

    suppressEventsRef.current = true
    lastLoadedMovieRef.current = {
      id: movie.id,
      url: movie.url,
    }

    /** 带解析进度的 B站 在线解析，读取影片播放模式偏好 */
    const resolveOnline = async (
      forceRefresh = false
    ): Promise<ResolvedMovieSource> => {
      setIsResolving(true)
      try {
        // CLI 未连接由 getEffectivePreferMp4 回退 MP4
        return await resolveBilibiliOnline(movie, undefined, {
          preferMp4: getEffectivePreferMp4(movie.id),
          forceRefresh,
        })
      } finally {
        setIsResolving(false)
      }
    }

    const loadMovie = async () => {
      // 直播 URL 带签名且随开播变化，也不记录进度，不参与恢复
      const liveMovie = extractLiveRoomId(movie.url) > 0
      // 恢复按 currentMovieId 匹配（B站 URL 每次解析都变），设时间并暂停
      const recovery = initialPlaybackRef.current
      const isRecovery =
        !liveMovie &&
        !appliedPlaybackRef.current &&
        !!recovery &&
        typeof recovery.currentMovieId === 'number' &&
        recovery.currentMovieId === movie.id
      const recoveryTime = isRecovery ? recovery!.currentTime : 0

      // 重试辅助：清空失败标记并可记录原因
      const resetForRetry = (errMsg?: string) => {
        suppressEventsRef.current = false
        lastLoadedMovieRef.current = null
        // 记入失败集合，等用户点重试
        failedLoadMovieIdsRef.current.add(movie.id)
        if (isRecovery) {
          appliedPlaybackRef.current = false
        }
        setLoadMovieError(errMsg ?? null)
      }

      // B站 在线解析 playurl；ani-subs/Kazumi 走 sourceMeta 重解析；其他用影片字段
      let resolved: ResolvedMovieSource
      try {
        if (
          sourceType === 'bilibili' &&
          (liveMovie || !(isRecovery && recovery?.sourceUrl))
        ) {
          resolved = await resolveOnline()
        } else if (
          sourceType === 'anime' ||
          sourceType === 'cms' ||
          sourceType === 'kazumi' ||
          sourceType === 'anich'
        ) {
          // 番剧/CMS 源 URL 短期有效，每次重解析，不复用旧 URL
          setIsResolving(true)
          try {
            resolved = await resolveMovieSource({
              movie,
              sourceType,
              recovery: null,
            })
          } finally {
            setIsResolving(false)
          }
        } else {
          resolved = await resolveMovieSource({
            movie,
            sourceType,
            recovery: isRecovery ? recovery : null,
          })
        }
      } catch (err) {
        // 已被更新加载取代则静默放弃
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        console.error('[useWatchTogether] 解析视频源失败:', err)
        message.error(
          err instanceof Error ? err.message : translate('视频源解析失败')
        )
        resetForRetry(
          err instanceof Error ? err.message : translate('视频源解析失败')
        )
        return
      }
      // 解析成功但已过期：不写 store、不 attach
      if (!mountedRef.current || loadSeqRef.current !== seq) return

      // 同步清晰度 UI 状态（复用恢复 URL 时保持）
      if (sourceType === 'bilibili' && !resolved.reusedRecoveryUrl) {
        if (resolved.acceptQuality?.length) {
          quality.setAvailableQualities(resolved.acceptQuality)
        }
        quality.setCurrentQuality(
          resolved.currentQn ?? resolved.acceptQuality?.[0]?.id ?? null
        )
      }

      const buildNewState = (r: ResolvedMovieSource): WatchTogetherState => ({
        sourceUrl: r.sourceUrl,
        sourceType,
        audioUrl: r.audioUrl,
        format: r.format,
        videoCodec: r.videoCodec,
        audioCodec: r.audioCodec,
        cid: r.cid,
        // headers 从恢复状态取，保证防盗链源恢复后仍可 attach
        headers: r.headers,
        isPlaying: isRecovery ? recovery!.isPlaying !== false : true,
        currentTime: recoveryTime,
        playbackRate: isRecovery
          ? (recovery!.playbackRate ?? watchTogether.playbackRate)
          : watchTogether.playbackRate,
        duration: r.duration,
        currentQn: r.currentQn,
        acceptQuality: r.acceptQuality,
        // 缓冲模式仅 B站 DASH 启用，直播是无尽流不适用
        bufferMode:
          sourceType === 'bilibili' &&
          r.isLive !== true &&
          r.format === 'dash' &&
          getBilibiliParseOptions(movie.id).bufferMode === true,
        // 影片级浏览器播放引擎开关（添加影片时设置），随状态广播给观众
        playsvideoEnabled: r.playsvideoEnabled !== false,
        // 挂载直链模式：直连失败不回退服务器代理，直接提示错误
        noProxyFallback: r.noProxyFallback ?? false,
        // 直播源：观众端据此跳过进度校正/seek，各自贴近直播边缘播放
        isLive: r.isLive === true,
        // 直播线路：CLI=各端本地 CLI 拉 CDN（省服务器带宽），中转=经服务器转发
        liveDirect: r.liveDirect === true,
      })

      const applyAndRecover = async (
        state: WatchTogetherState,
        blobs?: { videoBlob: Blob; audioBlob: Blob }
      ) => {
        // 恢复时间作为 startTime，引擎从对应字节位置下载
        const startTime =
          isRecovery && recoveryTime > 0 ? recoveryTime : undefined
        await applySourceToVideo(video, state, startTime, blobs)
        // attach 完成后若已过期，不恢复进度也不动抑制
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        if (isRecovery) {
          // 恢复：先把播放位置对齐，再按刷新前的播放意图继续。
          // 不能无条件 pause——房主一刷新就把整个房间按成暂停，观众跟着停。
          let seeked = true
          if (recoveryTime > 0) {
            seeked = await seekToResumeTime(video, recoveryTime)
          }
          // 定位期间可能有新的加载接管或实例卸载，别动别人的媒体
          if (!mountedRef.current || loadSeqRef.current !== seq) {
            suppressEventsRef.current = false
            return
          }
          restorePlaybackRate(video, latestPlaybackRate(state.playbackRate))
          const wantPlay = recovery!.isPlaying !== false
          if (!wantPlay) video.pause()
          suppressEventsRef.current = false
          if (wantPlay) {
            await safePlay(video)
            if (!mountedRef.current || loadSeqRef.current !== seq) return
          } else if (isHostRef.current) {
            sendControl('pause')
          }
          appliedPlaybackRef.current = true
          if (isHostRef.current) {
            // 房主刷新期间观众切到服务器推算模式，这里按视频真实状态广播一次做对齐
            forceSync()
          }
          if (!wantPlay) {
            message.info(
              translate('已恢复到 {{value}}（已暂停）', {
                value: formatDuration(recoveryTime),
              })
            )
          }
          if (!seeked) {
            console.warn(
              '[useWatchTogether] 恢复进度定位失败，已从当前位置播放:',
              recoveryTime
            )
          }
          return
        }

        video.currentTime = 0
        restorePlaybackRate(video, latestPlaybackRate(state.playbackRate))
        // MKV attach 可达 5-10s；用户按了暂停就不补播，避免「已暂停仍有声音」
        const userPaused = wasUserPaused(video)
        if (!video.paused && !userPaused) {
          // 已自动起播则无需处理
        } else if (!userPaused) {
          void safePlay(video)
        }
        suppressEventsRef.current = false
        if (isHostRef.current) {
          // 用户暂停加载中的影片：广播暂停态
          const broadcast = userPaused ? { ...state, isPlaying: false } : state
          broadcastState(broadcast)
          sendControl(userPaused ? 'pause' : 'play')
        }
      }

      /** 缓冲模式：复用组件作用域的下载函数，避免与清晰度切换实现重复 */
      const newState = buildNewState(resolved)
      // 写 store 前复查代际
      if (!mountedRef.current || loadSeqRef.current !== seq) return
      setWatchTogether(newState)

      // attach 前先下载 m4s 到 IndexedDB
      let blobs: { videoBlob: Blob; audioBlob: Blob } | undefined
      if (newState.bufferMode) {
        try {
          blobs = await fetchBlobsForBufferModeLocal(newState, movie)
        } catch {
          if (mountedRef.current && loadSeqRef.current === seq) {
            // 缓冲失败已提示，重置状态允许重试
            resetForRetry(translate('缓冲下载失败'))
          }
          return
        }
      }
      // 下载期间实例已卸载或新加载接管：不 attach，也不写 store
      if (!mountedRef.current || loadSeqRef.current !== seq) return

      void applyAndRecover(newState, blobs).catch(async (err: unknown) => {
        // 已过期的失败不处理
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        // attach 失败必须释放抑制，否则事件全被吞、观众永久黑屏
        console.error('[useWatchTogether] applySourceToVideo 失败:', err)

        // 恢复时复用旧 B站 URL 失败（403/404）才重新解析
        if (resolved.reusedRecoveryUrl) {
          console.log('[useWatchTogether] 复用旧 B站 URL 失败，回退到重新解析')
          try {
            // 旧 URL 失效，绕过解析缓存
            const reResolved = await resolveOnline(true)
            if (!mountedRef.current || loadSeqRef.current !== seq) return
            if (reResolved.acceptQuality?.length) {
              quality.setAvailableQualities(reResolved.acceptQuality)
            }
            quality.setCurrentQuality(
              reResolved.currentQn ?? reResolved.acceptQuality?.[0]?.id ?? null
            )

            const reResolvedState = buildNewState(reResolved)
            setWatchTogether(reResolvedState)

            // 重新解析后需要重下 m4s
            let reBlobs: { videoBlob: Blob; audioBlob: Blob } | undefined
            if (reResolvedState.bufferMode) {
              try {
                reBlobs = await fetchBlobsForBufferModeLocal(
                  reResolvedState,
                  movie
                )
              } catch {
                if (mountedRef.current && loadSeqRef.current === seq) {
                  resetForRetry(translate('缓冲下载失败'))
                }
                return
              }
            }

            await applyAndRecover(reResolvedState, reBlobs)
            return
          } catch (retryErr) {
            if (!mountedRef.current || loadSeqRef.current !== seq) return
            console.error('[useWatchTogether] 回退重新解析失败:', retryErr)
            const retryMsg =
              retryErr instanceof Error
                ? retryErr.message
                : translate('B站视频解析失败')
            message.error(retryMsg)
            resetForRetry(retryMsg)
            return
          }
        }

        // 非回退路径：报错并允许重试
        const errMsg =
          err instanceof Error ? err.message : translate('视频源加载失败')
        message.error(errMsg)
        resetForRetry(errMsg)
      })
    }

    void loadMovie()
  }, [
    currentMovieId,
    movies,
    videoRef,
    watchTogether.playbackRate,
    setWatchTogether,
    applySourceToVideo,
    broadcastState,
    sendControl,
    forceSync,
    quality,
    suppressEventsRef,
    fetchBlobsForBufferModeLocal,
    retryToken,
  ])

  // 清空 currentMovieId 时立即暂停并清理媒体，房主观众均生效
  useEffect(() => {
    if (currentMovieId !== null) return
    const state = useRoomStore.getState().watchTogether
    // 预览播放没有影片库 id
    if (state.isPreview) return
    const video = videoRef.current
    if (video) {
      suppressEventsRef.current = true
      video.pause()
      video.removeAttribute('src')
      video.load()
      suppressEventsRef.current = false
    }
    cleanupMedia()
    lastLoadedMovieRef.current = null
    failedLoadMovieIdsRef.current.clear()
    // 同时清掉源快照，避免重挂载或心跳把已删除影片再 attach
    if (state.sourceUrl || state.isPlaying) {
      setWatchTogether({
        sourceUrl: '',
        sourceType: 'url',
        isPlaying: false,
        currentTime: 0,
        playbackRate: state.playbackRate,
        duration: 0,
      })
    }
  }, [
    currentMovieId,
    cleanupMedia,
    videoRef,
    suppressEventsRef,
    setWatchTogether,
  ])

  // 卸载/切房时释放 blob URL 与音频同步资源；同时作废旧实例所有在途加载
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // 旧实例的在途加载即使在 await 后恢复，也会因此判定过期，不再写 store/广播
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 卸载时递增代际以作废在途异步加载
      loadSeqRef.current++
      cleanupMedia()
    }
  }, [cleanupMedia])

  // 房间关闭：full=true 彻底停流；full=false 仅暂停，重连后恢复
  useEffect(() => {
    const handleTeardown = (e: Event) => {
      const detail = (e as CustomEvent<RoomMediaTeardownDetail>).detail
      const full = detail?.full ?? true
      const video = videoRef.current
      if (video) {
        video.pause()
        if (full) {
          // 先释放引擎资源，再清 src 并 load() 终止拉流
          cleanupMedia()
          video.removeAttribute('src')
          video.load()
        }
      }
      downloadAbortRef.current?.abort()
    }
    window.addEventListener(ROOM_MEDIA_TEARDOWN_EVENT, handleTeardown)
    return () =>
      window.removeEventListener(ROOM_MEDIA_TEARDOWN_EVENT, handleTeardown)
  }, [cleanupMedia, videoRef])

  // B站 CDN 地址 deadline 过期后 MSE fetch 返回 403、播放器 stalled。
  // 房主自动重新解析：10s→20s→40s→60s 退避，连续 3 次后停并提示一次。
  // 冷却用 ref 保存，effect 重订阅不归零；换影片时计数重置
  useEffect(() => {
    if (!isHostRef.current) return
    const video = videoRef.current
    if (!video) return

    const state = useRoomStore.getState().watchTogether
    if (state.sourceType !== 'bilibili') return
    const sourceSignature = `${state.sourceUrl}\n${state.audioUrl ?? ''}`
    if (autoReloadSourceRef.current !== sourceSignature) {
      autoReloadSourceRef.current = sourceSignature
      autoReloadProgressRef.current = video.currentTime
    }

    const MAX_AUTO_RELOADS = 3
    const BASE_COOLDOWN_MS = 10000
    const MAX_COOLDOWN_MS = 60000

    let debounceTimer: ReturnType<typeof setTimeout> | null = null

    const triggerReload = () => {
      const current = useRoomStore.getState().watchTogether
      if (
        suppressEventsRef.current ||
        isReloadingBilibiliRef.current ||
        current.sourceType !== 'bilibili' ||
        current.bufferMode
      )
        return
      if (autoReloadCountRef.current >= MAX_AUTO_RELOADS) {
        if (!autoReloadNotifiedRef.current) {
          autoReloadNotifiedRef.current = true
          message.warning(
            translate(
              '自动重载已达上限，视频仍无法播放，请手动重载、切换清晰度或更换影片'
            )
          )
        }
        return
      }
      // 按已重载次数指数退避
      const cooldown = Math.min(
        BASE_COOLDOWN_MS * 2 ** autoReloadCountRef.current,
        MAX_COOLDOWN_MS
      )
      const now = Date.now()
      if (now - lastAutoReloadAtRef.current < cooldown) {
        return
      }
      lastAutoReloadAtRef.current = now
      autoReloadCountRef.current += 1
      void reloadBilibili()
    }

    const handleStalled = () => {
      if (suppressEventsRef.current) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(triggerReload, 5000)
    }
    const handleError = () => {
      if (suppressEventsRef.current) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(triggerReload, 2000)
    }
    const checkDeadline = () => {
      const current = useRoomStore.getState().watchTogether
      if (
        autoReloadProgressRef.current != null &&
        !suppressEventsRef.current &&
        !isReloadingBilibiliRef.current &&
        !video.error &&
        !video.paused &&
        video.currentTime > autoReloadProgressRef.current + 2
      ) {
        autoReloadCountRef.current = 0
        autoReloadNotifiedRef.current = false
        autoReloadProgressRef.current = null
      }
      if (
        isBilibiliUrlExpiring(current.sourceUrl) ||
        isBilibiliUrlExpiring(current.audioUrl ?? '')
      )
        triggerReload()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkDeadline()
    }

    video.addEventListener('stalled', handleStalled)
    video.addEventListener('error', handleError)
    video.addEventListener('timeupdate', checkDeadline)
    document.addEventListener('visibilitychange', onVisibility)
    const deadlineTimer = setInterval(checkDeadline, 10_000)
    checkDeadline()

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      clearInterval(deadlineTimer)
      video.removeEventListener('stalled', handleStalled)
      video.removeEventListener('error', handleError)
      video.removeEventListener('timeupdate', checkDeadline)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [
    videoRef,
    reloadBilibili,
    suppressEventsRef,
    watchTogether.sourceType,
    watchTogether.sourceUrl,
    watchTogether.audioUrl,
  ])

  // 自动连播仅房主生效，开关是本地状态；观众跟随 play-movie 广播。
  // movies/currentMovieId 经 getState() 读取，避免监听器反复重挂
  const autoContinueEnabled = useRoomStore((s) => s.autoContinueEnabled)
  const roomMode = useRoomStore((s) => s.mode)
  useEffect(() => {
    if (!isHost || !autoContinueEnabled || roomMode === 'screen-share') return
    const video = videoRef.current
    if (!video) return

    const handleEnded = () => {
      const state = useRoomStore.getState()
      const idx = state.movies.findIndex((m) => m.id === state.currentMovieId)
      if (idx === -1) return
      if (idx >= state.movies.length - 1) {
        message.info(translate('已连播到影片列表末尾'))
        return
      }
      const next = state.movies[idx + 1]
      socket?.emit('play-movie', { roomId, movieId: next.id })
      state.setCurrentMovieId(next.id)
      message.info(translate('自动连播:《{{title}}》', { title: next.title }))
    }

    video.addEventListener('ended', handleEnded)
    return () => video.removeEventListener('ended', handleEnded)
  }, [isHost, autoContinueEnabled, roomMode, videoRef, socket, roomId])

  /** 房主端播放预览源：不写入影片列表，直接加载并广播 */
  const previewPlay = useCallback(
    (params: PreviewPlayRequest) => {
      const video = videoRef.current
      if (!video) return

      // 预览即新代际，使进行中的加载过期
      const seq = ++loadSeqRef.current
      // 新代际重置旧抑制
      resetSuppression(suppressEventsRef)

      const newState: WatchTogetherState = {
        sourceUrl: params.url,
        sourceType: params.sourceType || 'anime',
        audioUrl: params.audioUrl,
        format: params.format,
        videoCodec: params.videoCodec,
        audioCodec: params.audioCodec,
        isPlaying: true,
        currentTime: 0,
        playbackRate: watchTogether.playbackRate,
        duration: params.duration ?? 0,
        headers: params.headers,
        // 预览源遵循影片级引擎开关
        playsvideoEnabled: params.playsvideoEnabled !== false,
        noProxyFallback: params.noProxyFallback === true,
        isPreview: true,
        previewTitle: params.title,
      }

      setWatchTogether(newState)
      // 清空影片标记，避免 loadMovie 覆盖预览源
      setCurrentMovieId(null)

      suppressEventsRef.current = true
      void applySourceToVideo(video, newState)
        .then(() => {
          if (!mountedRef.current || loadSeqRef.current !== seq) return
          video.currentTime = 0
          restorePlaybackRate(video, latestPlaybackRate(newState.playbackRate))
          if (video.paused) {
            void safePlay(video)
          }
          suppressEventsRef.current = false
          // 广播给观众
          broadcastState(newState)
          // 专用事件通知观众加载预览源
          socket?.emit('play-preview-source', {
            roomId,
            source: {
              url: params.url,
              title: params.title,
              sourceType: params.sourceType,
              format: params.format,
              audioUrl: params.audioUrl,
              videoCodec: params.videoCodec,
              audioCodec: params.audioCodec,
              headers: params.headers,
              duration: params.duration,
              playsvideoEnabled: params.playsvideoEnabled,
              noProxyFallback: params.noProxyFallback === true,
            },
          })
        })
        .catch((err: unknown) => {
          if (!mountedRef.current || loadSeqRef.current !== seq) return
          console.error('[useWatchTogether] previewPlay 加载失败:', err)
          suppressEventsRef.current = false
          message.error(
            err instanceof Error ? err.message : translate('预览源加载失败')
          )
        })
    },
    [
      videoRef,
      watchTogether.playbackRate,
      setWatchTogether,
      setCurrentMovieId,
      applySourceToVideo,
      broadcastState,
      socket,
      roomId,
      suppressEventsRef,
    ]
  )

  // 消费 pendingPreviewPlay 并清除，避免重渲染导致多次 applySourceToVideo
  useEffect(() => {
    if (!pendingPreviewPlay) return
    const payload = pendingPreviewPlay
    setPendingPreviewPlay(null)
    previewPlay(payload)
  }, [pendingPreviewPlay, previewPlay, setPendingPreviewPlay])

  return {
    watchTogether,
    setWatchTogether,
    videoRef,
    isHost,
    broadcastState,
    sendControl,
    forceSync,
    suppressEventsRef,
    applySourceToVideo,
    cleanupMedia,
    reloadVideo,
    previewPlay,
    currentQuality: quality.currentQuality,
    availableQualities: quality.availableQualities,
    isSwitchingQuality: quality.isSwitchingQuality,
    changeQuality,
    // B站 解析进度
    isResolving,
    // 浏览器转码引擎 attach 进度（spinner 下方展示，null = 无进度）
    attachProgress,
    reloadBilibili,
    loadMovieError,
    retryLoadMovie,
    broadcastDanmakuTrackChange,
    broadcastSubtitleTrackChange,
    setSubtitleTrackIndex,
    subtitleTrackIndex,
    danmakuTrackId,
    onDanmakuTrackChange,
    onSubtitleTrackChange,
  }
}
