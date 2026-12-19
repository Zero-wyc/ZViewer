import { useCallback, useMemo, useState } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { resolveBilibiliWithOptions } from './bilibiliApi'
import type { QualityOption, ResolvedSource } from './types'
import { useRoomStore } from '@/store/roomStore'
import type { WatchTogetherState, Movie } from '@/store/roomStore'
import { safePlay } from '@/modules/sync-playback/safePlay'
import { getBilibiliParseOptions } from './parseOptions'
import {
  extractBvid,
  extractBangumiId,
  resolveBilibiliViaCli,
  resolveBangumiViaCli,
} from './cliApi'
import {
  getEffectivePreferMp4,
  resolveBilibiliCliProxyDecision,
} from '@/modules/movie-source/resolver'
import { t } from '@/i18n'

function qualitiesEqual(a: QualityOption[], b: QualityOption[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].label !== b[i].label) return false
  }
  return true
}

/**
 * 清晰度 hook 的依赖上下文，由 useWatchTogether 提供。
 * 切换通过 broadcastState 推完整 state（含 currentQn）；旧 quality-change 事件已删除。
 * 缓冲模式由注入的 fetchBlobsForBufferMode 回调下载新 m4s；不传则降级为 URL 播放
 */
export interface BilibiliQualityContext {
  videoRef: RefObject<HTMLVideoElement>
  isHostRef: MutableRefObject<boolean>
  suppressEventsRef: MutableRefObject<boolean>
  applySourceToVideo: (
    video: HTMLVideoElement,
    state: WatchTogetherState,
    startTime?: number,
    blobs?: { videoBlob: Blob; audioBlob: Blob }
  ) => Promise<void>
  setWatchTogether: (state: WatchTogetherState) => void
  broadcastState: (state: WatchTogetherState) => void
  setIsResolving: (v: boolean) => void
  /** 缓冲下载回调：undefined 表示失败并降级 URL 播放；movie 由调用方传入避免查表 */
  fetchBlobsForBufferMode?: (
    state: WatchTogetherState,
    movie: Movie
  ) => Promise<{ videoBlob: Blob; audioBlob: Blob }>
  /** 宿主实例是否已卸载（切影片重挂载后丢弃过期异步结果） */
  isStale?: () => boolean
}

export interface ApplyQualityChangeOptions {
  /** 是否广播给观众（房主 true，观众 false） */
  broadcast?: boolean
  /** 已解析的结果（来自 MovieListPanel 预解析），不传则内部调用 resolveBilibiliWithOptions */
  resolved?: ResolvedSource
}

/** 清晰度切换 hook：封装状态管理与房主/观众/列表触发的统一切换 */
export function useBilibiliQuality(ctx: BilibiliQualityContext) {
  const [currentQuality, setCurrentQuality] = useState<number | null>(null)
  const [availableQualities, setAvailableQualities] = useState<QualityOption[]>(
    []
  )
  const [isSwitchingQuality, setIsSwitchingQuality] = useState(false)

  /** 统一切换：传入 resolved 则跳过内部解析，应用新源、保留进度、失败回退、广播 */
  const applyQualityChange = useCallback(
    async (
      movie: Movie,
      qn: number | undefined,
      options: ApplyQualityChangeOptions = {}
    ): Promise<void> => {
      const video = ctx.videoRef.current
      if (!video) return

      const state = useRoomStore.getState().watchTogether
      const { broadcast = false, resolved: preResolved } = options

      // 有 preResolved（含分 P 切换）时跳过 format 检查，MP4 下也允许切换
      if (
        state.sourceType !== 'bilibili' ||
        (!preResolved && state.format !== 'dash')
      )
        return

      setIsSwitchingQuality(true)
      ctx.setIsResolving(true)
      // eslint-disable-next-line react-hooks/immutability -- ref.current 设计为可变
      ctx.suppressEventsRef.current = true

      const preserveTime = video.currentTime
      const shouldPlay = !video.paused
      // 直播源：切清晰度等于换一条流，没有可保留的播放位置
      const isLive = state.isLive === true

      try {
        let resolved: ResolvedSource
        if (preResolved) {
          resolved = preResolved
        } else {
          const { cliOnly, proxyUrl } = resolveBilibiliCliProxyDecision(movie)
          if (cliOnly && !proxyUrl) {
            throw new Error(
              t(
                '该影片已开启「仅允许CLI模式」：请安装并连接 ZViewer CLI 后观看'
              )
            )
          }
          if (proxyUrl) {
            // PGC（番剧 ep/ss 链接）：按 epId 走 CLI 番剧解析分支
            const bangumiId = extractBangumiId(movie.url)
            if (bangumiId?.epId) {
              resolved = await resolveBangumiViaCli(
                proxyUrl,
                bangumiId.epId,
                movie.cid,
                qn,
                false,
                true
              )
            } else {
              const bvid = extractBvid(movie.url)
              if (bvid && movie.cid) {
                resolved = await resolveBilibiliViaCli(
                  proxyUrl,
                  bvid,
                  movie.cid,
                  qn,
                  false,
                  true
                )
              } else {
                throw new Error(t('无法提取 BV 号或 cid，无法使用 CLI 代理'))
              }
            }
          } else {
            // CLI 未连时按偏好回退服务器 MP4；movieId 让服务端用房主 Cookie 解析
            resolved = await resolveBilibiliWithOptions(
              movie.url,
              qn,
              undefined,
              {
                preferMp4: getEffectivePreferMp4(movie.id),
                movieId: movie.id,
                // 多 P 视频：按当前分 P 解析（movie.url 不含分 P 信息）
                page: movie.currentPage,
              }
            )
          }
        }

        if (ctx.isStale?.()) return
        if (!resolved.videoUrl) {
          throw new Error(t('未获取到对应清晰度的播放地址'))
        }

        const newState: WatchTogetherState = {
          ...state,
          sourceUrl: resolved.videoUrl,
          audioUrl: resolved.audioUrl,
          videoCodec: resolved.videoCodec,
          audioCodec: resolved.audioCodec,
          format: resolved.format,
          cid: resolved.cid ?? state.cid,
          duration: resolved.duration ?? state.duration,
          currentQn: resolved.currentQn ?? qn,
          acceptQuality: resolved.acceptQuality,
          isPlaying: shouldPlay,
          currentTime: isLive ? 0 : preserveTime,
          // 切换后保持缓冲偏好；仅 DASH 启用，失败降级 URL 播放
          bufferMode:
            state.sourceType === 'bilibili' &&
            resolved.format === 'dash' &&
            getBilibiliParseOptions(movie.id).bufferMode === true,
        }

        // 缓冲模式：在 attach 前先下载新清晰度的 m4s 到 IndexedDB
        let blobs: { videoBlob: Blob; audioBlob: Blob } | undefined
        if (newState.bufferMode && ctx.fetchBlobsForBufferMode) {
          try {
            blobs = await ctx.fetchBlobsForBufferMode(newState, movie)
          } catch {
            // 缓冲失败已提示，保持 bufferMode 不自动降级
            return
          }
        }
        if (ctx.isStale?.()) return

        ctx.setWatchTogether(newState)
        await ctx.applySourceToVideo(video, newState, undefined, blobs)
        // attach 期间已切影片：不动新实例的进度/播放状态
        if (ctx.isStale?.()) return
        if (!isLive && preserveTime > 0) {
          video.currentTime = preserveTime
        }
        if (shouldPlay) {
          void safePlay(video)
        }

        setCurrentQuality(newState.currentQn ?? null)
        setAvailableQualities(newState.acceptQuality ?? [])

        // 只通过 broadcastState 推完整 state；观众由 syncFromState 更新，缓冲字段触发下载
        if (broadcast && ctx.isHostRef.current) {
          ctx.broadcastState(newState)
        }
      } catch (err) {
        if (ctx.isStale?.()) return
        console.error('[useBilibiliQuality] 切换清晰度失败:', err)
        // 失败回滚：store 也要恢复到变更新源之前的快照，否则下一次广播会继续发失败的新源
        ctx.setWatchTogether(state)
        // 回退到原 source
        try {
          await ctx.applySourceToVideo(video, state)
          if (!isLive && preserveTime > 0) {
            video.currentTime = preserveTime
          }
          if (shouldPlay) {
            void safePlay(video)
          }
        } catch {
          // 忽略恢复失败
        }
      } finally {
        ctx.suppressEventsRef.current = false
        setIsSwitchingQuality(false)
        ctx.setIsResolving(false)
      }
    },
    // 只依赖稳定引用：ctx 每次渲染都是新对象，直接依赖会导致 effect 无限 setState
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      ctx.videoRef,
      ctx.isHostRef,
      ctx.suppressEventsRef,
      ctx.applySourceToVideo,
      ctx.setWatchTogether,
      ctx.broadcastState,
      ctx.setIsResolving,
    ]
  )

  /** 同步 watchTogether state 中的清晰度信息 */
  const syncFromState = useCallback((state: WatchTogetherState) => {
    if (
      state.sourceType === 'bilibili' &&
      state.format === 'dash' &&
      state.sourceUrl
    ) {
      const nextQualities = state.acceptQuality ?? []
      const nextQuality = state.currentQn ?? null
      setAvailableQualities((prev) =>
        qualitiesEqual(prev, nextQualities) ? prev : nextQualities
      )
      setCurrentQuality((prev) => (prev === nextQuality ? prev : nextQuality))
    } else {
      setAvailableQualities((prev) => (prev.length === 0 ? prev : []))
      setCurrentQuality((prev) => (prev === null ? prev : null))
    }
    // 切源时重置切换中标记
    setIsSwitchingQuality((prev) => (prev === false ? prev : false))
  }, [])

  // useMemo 稳定 quality 引用，避免下游 effect 依赖新对象导致无限 setState
  return useMemo(
    () => ({
      currentQuality,
      availableQualities,
      isSwitchingQuality,
      setCurrentQuality,
      setAvailableQualities,
      setIsSwitchingQuality,
      applyQualityChange,
      syncFromState,
    }),
    [
      currentQuality,
      availableQualities,
      isSwitchingQuality,
      applyQualityChange,
      syncFromState,
    ]
  )
}
