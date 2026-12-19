/**
 * 视频源管理：把 WatchTogetherState 的源应用到 video，含 MSE DASH 合并、音频同步与挂载时源恢复
 * 底层用 player 模块的 usePlayerSource 做引擎选择与 attach，这里做字段映射与观众端覆盖源解析
 * 源地址以房主广播为准；restoredRef 保证每个挂载周期只恢复一次源
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { useRoomStore } from '@/store/roomStore'
import { message } from '@/components/ui/message'
import { usePlayerSource } from '@/modules/player'
import type { PlayerSource } from '@/modules/player'
import { waitForMetadata } from '@/modules/player/utils'
import { wasUserPaused } from '@/modules/player/services/pause-intent'
import { getBilibiliParseOptions } from '@/modules/bilibili/parseOptions'
import { buildCliProxyUrl } from '@/modules/bilibili/cliApi'
import {
  getActiveCliProxyUrl,
  resolveBilibiliOnline,
  getEffectivePreferMp4,
} from '@/modules/movie-source/resolver'
import { isCliProxyUrl } from '@/modules/player/services/url-proxy'
import { getAccessToken, isAccessTokenExpired } from '@/lib/authTransport'
import { refreshAccessToken } from '@/lib/api'
import { resolveMovieDirectUrl } from '@/modules/direct-link/directLinkApi'
import { getEmbyApiMovieSource } from '@/modules/emby/embyApi'
import { getEmbyMediaSourceId } from '@/modules/emby/playbackMode'
import type { WatchTogetherState } from '../types'
import type { ResolvedSource } from '@/modules/bilibili/types'
import { safePlay } from '../safePlay'
import { executeSeek } from '../services'
import type { SeekToResult } from '../services'
import { t } from '@/i18n'

interface ViewerLocalOverride {
  movieId: number
  resolved: ResolvedSource
}

/** 直链挂载源：URL 是签名直链或实时解析结果，需要按影片重解析 */
function isDirectMountSourceType(sourceType: string | undefined): boolean {
  return (
    sourceType === 'openlist' ||
    sourceType === 'webdav' ||
    sourceType === 'emby' ||
    sourceType === 'jellyfin'
  )
}

/**
 * 刷新直链挂载影片的播放地址：
 * - OpenList/WebDAV 直链签名会过期、挂载地址可能变更，向 /api/direct-resolve 重取；
 * - Emby/Jellyfin 直链内嵌上游令牌且随版本/能力变化，向 movie-source 实时解析。
 * 失败时沿用广播中已有地址，不阻断播放。
 */
async function refreshDirectMountSource(
  state: WatchTogetherState,
  movieId: number | null | undefined,
  force: boolean
): Promise<WatchTogetherState> {
  if (movieId == null || !state.sourceUrl) return state
  const movie = useRoomStore.getState().movies.find((m) => m.id === movieId)
  if (!movie || movie.directLink !== true) return state
  const kind = state.sourceType
  if (kind === 'openlist' || kind === 'webdav') {
    try {
      const url = await resolveMovieDirectUrl(movie.id, { force })
      if (url && url !== state.sourceUrl) return { ...state, sourceUrl: url }
    } catch (err) {
      console.warn('[useVideoSource] 直链重解析失败，沿用当前地址:', err)
    }
    return state
  }
  if (kind === 'emby' || kind === 'jellyfin') {
    try {
      const source = await getEmbyApiMovieSource(
        kind,
        movie.id,
        getEmbyMediaSourceId(state.sourceUrl) ??
          getEmbyMediaSourceId(movie.url),
        true
      )
      const url = source.resolvedDirectUrl || source.directUrl
      if (!url) return state
      return {
        ...state,
        sourceUrl: url,
        format: source.format,
        audioCodec: source.audioCodec ?? state.audioCodec,
      }
    } catch (err) {
      console.warn('[useVideoSource] 直链影片实时解析失败，沿用当前地址:', err)
    }
  }
  return state
}

/**
 * 确保观众端按本地解析偏好获得独立的 B站 源
 * 房主 hostCliEnabled=true 但观众本地未开 CLI 时强制 MP4（观众用不了房主的 CLI）
 * 本地偏好与房主一致且房主源不是 CLI 代理时返回 null，直接用房主源
 */
async function ensureViewerLocalOverride(
  state: WatchTogetherState
): Promise<ViewerLocalOverride | null> {
  const storeState = useRoomStore.getState()
  const movieId = storeState.currentMovieId
  if (movieId == null || state.sourceType !== 'bilibili' || !state.sourceUrl) {
    return null
  }
  const movie = storeState.movies.find((m) => m.id === movieId)
  if (!movie?.url || !movie.cid) {
    return null
  }

  // cliOnly：观众必须本机 CLI 已连接，服务器零媒体流量，禁止回退广播源与服务器转发
  // 设置引导标记后返回 null，applySourceToVideo 据此跳过挂载，由覆盖层显示安装引导
  if (movie.cliOnly === true && !getActiveCliProxyUrl()) {
    storeState.setViewerCliRequiredMovieId(movieId)
    return null
  }
  if (storeState.viewerCliRequiredMovieId === movieId) {
    storeState.setViewerCliRequiredMovieId(null)
  }

  const effectivePreferMp4 = getEffectivePreferMp4(movieId)
  const hostIsMp4 = state.format === 'mp4'
  const existing = storeState.viewerCliResolvedSource
  const existingIsMp4 = existing?.resolved.format === 'mp4'

  // 房主启用 CLI 但观众本地未启用时强制 MP4，CLI 只是房主本地代理
  const viewerCliEnabled = getBilibiliParseOptions(movieId).cliEnabled
  const forceViewerMp4 = !!state.hostCliEnabled && !viewerCliEnabled
  const adjustedPreferMp4 = forceViewerMp4 || effectivePreferMp4

  // 本地偏好与房主一致且房主源不是 CLI 代理地址：直接使用房主广播源
  if (adjustedPreferMp4 === hostIsMp4 && !isCliProxyUrl(state.sourceUrl)) {
    if (existing?.movieId === movieId) {
      storeState.setViewerCliResolvedSource(null)
    }
    return null
  }

  // 已有匹配的本地覆盖直接复用；cid 必须一致，房主切分P后旧覆盖失效
  if (
    existing?.movieId === movieId &&
    existingIsMp4 === adjustedPreferMp4 &&
    existing.resolved.cid === state.cid
  ) {
    return existing
  }

  // 按本地偏好独立解析（服务器默认以房主 Cookie 身份执行）
  try {
    const resolved = await resolveBilibiliOnline(movie, undefined, {
      preferMp4: adjustedPreferMp4,
      // 多P视频切P只更新 movie.cid/currentPage，必须显式传 page 才能解析到当前分P
      page: movie.currentPage,
    })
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
    const override: ViewerLocalOverride = {
      movieId: movie.id,
      resolved: resolvedSource,
    }
    storeState.setViewerCliResolvedSource(override)
    return override
  } catch (err) {
    console.error('[useVideoSource] 观众本地解析失败:', err)
    // 失败后清除旧覆盖，回退到房主源（可能无法播放，由上层提示）
    if (existing?.movieId === movieId) {
      storeState.setViewerCliResolvedSource(null)
    }
    return null
  }
}

/**
 * 将观众本地覆盖源合并进房主广播状态（CLI 清晰度覆盖与本地偏好独立解析共用）。
 */
function withViewerOverride(
  state: WatchTogetherState,
  resolved: ResolvedSource
): WatchTogetherState {
  return {
    ...state,
    sourceUrl: resolved.videoUrl,
    audioUrl: resolved.audioUrl,
    format: resolved.format,
    videoCodec: resolved.videoCodec,
    audioCodec: resolved.audioCodec,
    duration: resolved.duration ?? state.duration,
    currentQn: resolved.currentQn,
  }
}

export interface UseVideoSourceOptions {
  videoRef: RefObject<HTMLVideoElement | null>
  suppressEventsRef: MutableRefObject<boolean>
  watchTogether: WatchTogetherState
  /** 房主标识 ref：挂载恢复 effect 跳过房主，避免与 loadMovie 并发 attach 互相 abort */
  isHostRef: MutableRefObject<boolean>
}

export interface UseVideoSourceReturn {
  applySourceToVideo: (
    video: HTMLVideoElement,
    state: WatchTogetherState,
    startTime?: number,
    blobs?: { videoBlob: Blob; audioBlob: Blob }
  ) => Promise<void>
  cleanupMedia: () => void
  restoredRef: MutableRefObject<boolean>
  /** seek 到目标时间（MSE 流不重建 MediaSource，普通流返回 success=false） */
  seekTo: (video: HTMLVideoElement, targetTime: number) => Promise<SeekToResult>
  /** 重载视频源（重载按钮用）：从当前播放位置附近重新 attach */
  reloadVideo: (video: HTMLVideoElement) => Promise<void>
  /** attach 进度（playsvideo 引擎上报），完成/失败/被取代后复位 null */
  attachProgress: { stage: string; detail?: string } | null
}

/**
 * attach 阶段 → 文案，stage 取值见 PlayerSource.onAttachProgress
 */
export const ATTACH_STAGE_LABELS: Record<string, string> = {
  probe: '正在解析容器与轨道',
  index: '正在建立关键帧索引',
  ffmpeg: '正在加载音频转码组件',
  seg0: '正在生成首个分段',
  decision: '已选定播放路径',
  workers: '正在启动转码 worker',
  segments: '正在产出分段',
}

/**
 * WatchTogetherState → PlayerSource 字段映射，只抽引擎 attach 需要的最小字段集
 * 可选 blobs：缓冲模式的本地 Blob，dash.js 用 blob URL 加载跳过服务器代理
 */
function toPlayerSource(
  state: WatchTogetherState,
  startTime?: number,
  blobs?: { videoBlob: Blob; audioBlob: Blob }
): PlayerSource {
  const source: PlayerSource = {
    url: state.sourceUrl,
    audioUrl: state.audioUrl,
    format: state.format,
    videoCodec: state.videoCodec,
    audioCodec: state.audioCodec,
    headers: state.headers,
    // 影片级浏览器播放引擎开关，shouldUsePlaysVideo 的唯一门控（原生失败不回退管线）
    playsvideoEnabled: state.playsvideoEnabled,
    // 挂载直链模式：直连失败不回退服务器代理，直接提示错误
    noProxyFallback: state.noProxyFallback,
    // 后端权威时长：B站 fMP4 的 mvhd.duration 为 0，MSE 引擎需用它设 mediaSource.duration
    duration: state.duration,
    // 直播源：FLV 引擎据此启用 isLive（延迟追赶 / 断线重连 / 缓冲清理）
    isLive: state.isLive === true,
    // 线路 CLI：本机直连 CDN，失败不回退代理；下面按本机 CLI 可用性再校正。
    // Twitch 的往期直播也是 HLS + 同一批 CDN 域名，CLI 的清单改写对它同样生效，
    // 所以 isLive 为 false 时也允许走 CLI（否则卡片上的线路开关对录播是死开关）。
    liveDirect:
      state.liveDirect === true &&
      (state.isLive === true || state.sourceType === 'twitch'),
  }
  // 直播中断提示：FLV 引擎指数退避重连，耗尽后要让用户知道不是卡了
  // 重载会重新取流；CLI 线路的失败文案由引擎给出，这里如实透传
  if (state.isLive === true) {
    source.flvRuntimeEvents = {
      onStreamEnd: () => message.info(t('直播已结束')),
      onExhausted: (reason) =>
        // 直链失败后画面停住，提示留够时间让用户看清原因并自己切回中转
        message.warning(reason || t('直播流连接中断，点「重载」可重新连接'), {
          duration: 10000,
        }),
    }
  }
  if (startTime !== undefined && startTime > 0) {
    source.startTime = startTime
  }
  if (blobs) {
    source.videoBlob = blobs.videoBlob
    source.audioBlob = blobs.audioBlob
  }

  const movieId = useRoomStore.getState().currentMovieId
  // CLI 本地高画质代理：各客户端独立启用，不经房主广播，attach 前各自决定是否包装
  // cliOnly 影片强制包装，本机无 CLI 时已被 ensureViewerLocalOverride 拦截
  // 直播不走这里，线路只由 liveDirect 决定，两处都包会把 m3u8 也塞进 /proxy
  if (
    state.sourceType === 'bilibili' &&
    movieId != null &&
    state.isLive !== true
  ) {
    const movie = useRoomStore.getState().movies.find((m) => m.id === movieId)
    const { cliEnabled } = getBilibiliParseOptions(movieId)
    const cliOnly = movie?.cliOnly === true
    const proxyUrl = cliEnabled || cliOnly ? getActiveCliProxyUrl() : null
    if (proxyUrl) {
      source.url = buildCliProxyUrl(proxyUrl, state.sourceUrl)
      if (source.audioUrl) {
        source.audioUrl = buildCliProxyUrl(proxyUrl, source.audioUrl)
      }
    }
  }

  // 直播线路 CLI：B站 直播 CDN 校验 Referer，浏览器直连必 403，唯一实现就是本机 CLI
  // 包装必须按端做：房主广播的 sourceUrl 是 CDN 原地址，包成 127.0.0.1 别人打不开
  //
  // HLS 直播分两类：
  // - Twitch：master 里的子清单是**绝对 URL** 且 ACAO *，CLI 只代理主清单，
  //   子清单与分片由浏览器直连（ProxyLoader 的 liveDirect 分支原样放行），可行；
  // - B站：子清单用相对路径，包装后 hls.js 会基于代理 URL 拼错分片地址，退回中转。
  if (source.liveDirect === true) {
    const cli = getActiveCliProxyUrl()
    const hlsCliSupported =
      state.format === 'hls' && state.sourceType === 'twitch'
    if (cli && (state.format !== 'hls' || hlsCliSupported)) {
      // 往期直播按点播包装（不带 ref=live）：CLI 的 Referer 与清单改写按 host 判定，
      // 与直播同一套逻辑，但不应标成直播流
      source.url = buildCliProxyUrl(cli, state.sourceUrl, {
        live: state.isLive === true,
      })
    } else {
      // 无本地 CLI（或该源不支持 HLS+CLI）时退回服务器中转，liveDirect 必须一起改
      // false，否则按直连 CDN 处理必被防盗链拒绝
      console.warn(
        '[useVideoSource] 直播线路=CLI 但本地 CLI 不可用（或该 HLS 源不支持 CLI），改走服务器中转'
      )
      source.liveDirect = false
    }
  }
  return source
}

/** 播放状态快照：reloadVideo 前保存，attach 完成后恢复 */
interface PlaybackSnapshot {
  currentTime: number
  playbackRate: number
  volume: number
  muted: boolean
  paused: boolean
}

function takeSnapshot(video: HTMLVideoElement): PlaybackSnapshot {
  return {
    currentTime: video.currentTime,
    playbackRate: video.playbackRate,
    volume: video.volume,
    muted: video.muted,
    paused: video.paused,
  }
}

/** attach 完成后恢复播放状态（倍速 / 音量 / 静音 / 进度 / 播放暂停） */
async function restoreSnapshot(
  video: HTMLVideoElement,
  snapshot: PlaybackSnapshot
): Promise<void> {
  // 等待 metadata 加载完成后再恢复 currentTime，否则 seek 会被浏览器丢弃
  await waitForMetadata(video)

  if (video.playbackRate !== snapshot.playbackRate) {
    video.playbackRate = snapshot.playbackRate
  }
  if (video.volume !== snapshot.volume) {
    video.volume = snapshot.volume
  }
  if (video.muted !== snapshot.muted) {
    video.muted = snapshot.muted
  }
  if (snapshot.currentTime > 0) {
    try {
      video.currentTime = snapshot.currentTime
    } catch {
      /* ignore */
    }
  }
  if (!snapshot.paused) {
    void safePlay(video)
  } else if (!video.paused) {
    video.pause()
  }
}

export function useVideoSource({
  videoRef,
  suppressEventsRef,
  watchTogether,
  isHostRef,
}: UseVideoSourceOptions): UseVideoSourceReturn {
  // 播放期错误：B站源由 useWatchTogether 的 stalled/error 自动重载链路负责，这里过滤
  // token 过期自愈：播放期媒体请求不走 apiFetch（无内置刷新），401 后自动 refresh + reloadVideo
  // 防循环：上次自愈的 token 续期成功后才允许再次触发，refresh 失败则回归手动重载
  const authAutoReloadTokenRef = useRef<string | null>(null)
  const authReloadInFlightRef = useRef(false)
  // 直链刷新重载去重：同一 URL 只自动刷新重载一次，避免失败后无限循环
  const directRefreshTriedRef = useRef<string | null>(null)
  // reloadVideo 定义在后（依赖 forceReload / resolveViewerEffectiveState），经 ref 前向引用
  const reloadVideoRef = useRef<
    (video: HTMLVideoElement, forceDirectRefresh?: boolean) => Promise<void>
  >(async () => {})
  const handlePlaybackError = useCallback(
    (err: Error) => {
      const state = useRoomStore.getState().watchTogether
      if (state.sourceType === 'bilibili') return
      if (suppressEventsRef.current) return
      // 直链挂载源超时/过期：先强制刷新 URL 重载一次，仍失败再提示用户
      if (
        state.noProxyFallback === true &&
        state.sourceUrl &&
        isDirectMountSourceType(state.sourceType) &&
        directRefreshTriedRef.current !== state.sourceUrl
      ) {
        const video = videoRef.current
        if (video) {
          directRefreshTriedRef.current = state.sourceUrl
          console.warn('[useVideoSource] 直链播放中断，刷新直链后重载一次')
          void reloadVideoRef.current(video, true)
          return
        }
      }
      const currentToken = getAccessToken()
      if (
        state.sourceUrl &&
        !authReloadInFlightRef.current &&
        isAccessTokenExpired() &&
        currentToken !== authAutoReloadTokenRef.current
      ) {
        authAutoReloadTokenRef.current = currentToken
        authReloadInFlightRef.current = true
        console.warn(
          '[useVideoSource] 播放期媒体请求疑似 access token 过期，自动刷新并重载当前进度'
        )
        void (async () => {
          try {
            await refreshAccessToken()
            const video = videoRef.current
            if (video) await reloadVideoRef.current(video)
          } finally {
            authReloadInFlightRef.current = false
          }
        })()
        return
      }
      message.error(err.message)
    },
    [suppressEventsRef, videoRef]
  )

  // attach 进度：playsvideo 引擎经 onAttachProgress 上报，完成/失败/被取代时复位 null
  const [attachProgress, setAttachProgress] = useState<{
    stage: string
    detail?: string
  } | null>(null)
  const handleAttachProgress = useCallback((stage: string, detail?: string) => {
    setAttachProgress({ stage, detail })
  }, [])

  const { attachSource, cleanup, seekTo, forceReload } = usePlayerSource({
    videoRef,
    onPlaybackError: handlePlaybackError,
    onAttachProgress: handleAttachProgress,
  })
  const restoredRef = useRef(false)

  const cleanupMedia = cleanup

  // 观众端生效源解析的唯一入口：所有 attach/reload 路径都经此决定实际挂载的源
  // 优先复用已有本地覆盖（CLI 清晰度或本地偏好解析），无匹配时按本地偏好重新解析
  // 若部分路径绕过它，观众会在本地覆盖源与房主广播源之间反复翻转引擎，伴随 dash.js 残留崩溃
  const resolveViewerEffectiveState = useCallback(
    async (
      state: WatchTogetherState,
      options?: { forceDirectRefresh?: boolean }
    ): Promise<WatchTogetherState> => {
      if (!state.sourceUrl) return state
      // 房主常规挂载已在 resolveMovieSource 里拿到新鲜解析结果，跳过重复刷新；
      // 房主重载（forceDirectRefresh）与观众首挂载/重载仍要刷新直链地址
      if (isHostRef.current && !options?.forceDirectRefresh) return state
      const storeState = useRoomStore.getState()
      const currentMovieId = storeState.currentMovieId
      const refreshed = await refreshDirectMountSource(
        state,
        currentMovieId,
        options?.forceDirectRefresh === true
      )
      if (isHostRef.current) return refreshed
      // 刷新期间切了影片：旧解析结果不再适用
      if (useRoomStore.getState().currentMovieId !== currentMovieId)
        return state
      const existing = useRoomStore.getState().viewerCliResolvedSource
      // 分P切换检测：override 只记录解析时的 cid，房主切P后 cid 变化说明 override 过期
      // 必须重新解析当前分P，否则观众停留在切P前的旧分P
      const override =
        existing &&
        existing.movieId === currentMovieId &&
        existing.resolved.cid === refreshed.cid
          ? existing
          : await ensureViewerLocalOverride(refreshed)
      if (override && override.movieId === currentMovieId) {
        return withViewerOverride(refreshed, override.resolved)
      }
      return refreshed
    },
    [isHostRef]
  )

  // 把源应用到 video：DASH 或含 audioUrl 用 MSE 合并，其他格式直接设 video.src
  // 观众端格式与房主不一致时按本地偏好重新解析
  const applySourceToVideo = useCallback(
    async (
      video: HTMLVideoElement,
      state: WatchTogetherState,
      startTime?: number,
      blobs?: { videoBlob: Blob; audioBlob: Blob }
    ) => {
      if (!state.sourceUrl) {
        return
      }

      const effectiveState = await resolveViewerEffectiveState(state)

      // cliOnly 未满足（本机 CLI 未连接）时不挂载任何源，覆盖层据 viewerCliRequiredMovieId 显示引导
      if (
        !isHostRef.current &&
        useRoomStore.getState().viewerCliRequiredMovieId != null
      ) {
        return
      }

      await attachSource(
        video,
        toPlayerSource(effectiveState, startTime, blobs)
      )
    },
    [attachSource, resolveViewerEffectiveState, isHostRef]
  )

  // 组件重新挂载时从 roomStore 恢复源，restoredRef 保证每个挂载周期只恢复一次
  // 房主有 currentMovieId 时跳过，交由 loadMovie 处理，否则并发 applySourceToVideo 互相 abort
  useEffect(() => {
    const video = videoRef.current
    const storeState = useRoomStore.getState()
    const state = storeState.watchTogether
    if (!video || !state.sourceUrl || restoredRef.current) return

    // 房主有待加载的影片时，让 loadMovie effect 全权处理
    if (isHostRef.current && storeState.currentMovieId) {
      restoredRef.current = true
      return
    }

    restoredRef.current = true
    suppressEventsRef.current = true
    // 传 state.currentTime 作 startTime，DASH 引擎从对应字节偏移开始下载，否则要从头加载到该位置
    const startTime = state.currentTime > 0 ? state.currentTime : undefined
    void applySourceToVideo(video, state, startTime)
      .then(() => {
        if (state.currentTime > 0) {
          video.currentTime = state.currentTime
        }
        if (video.playbackRate !== state.playbackRate) {
          video.playbackRate = state.playbackRate
        }
        // 挂载恢复也要遵守自动播放策略；attach 期间用户按了暂停则不强制起播
        if (state.isPlaying && video.paused && !wasUserPaused(video)) {
          void safePlay(video)
        }
        suppressEventsRef.current = false
        setAttachProgress(null)
      })
      .catch((err: unknown) => {
        // attach 失败必须释放 suppressEventsRef，否则房主事件全被吞，观众永久黑屏
        console.error('[useVideoSource] 恢复视频源失败:', err)
        suppressEventsRef.current = false
        setAttachProgress(null)
        // 向用户展示错误（如不支持的视频格式），避免黑屏无反馈
        message.error(err instanceof Error ? err.message : t('视频源加载失败'))
      })
  }, [
    watchTogether.sourceUrl,
    applySourceToVideo,
    videoRef,
    suppressEventsRef,
    isHostRef,
  ])

  // 重载视频源：从当前播放位置附近重新 attach，完成后恢复原状态
  // 用于卡死、花屏、缓冲异常，以及 MSE seek 失败时重建引擎
  const reloadVideo = useCallback(
    async (video: HTMLVideoElement, forceDirectRefresh = true) => {
      // 在重载前快照当前播放状态（避免 attach 异步期间状态变化）
      const snapshot = takeSnapshot(video)

      // 获取最新 state，确保使用最新 URL（避免 URL 过期）
      const state = useRoomStore.getState().watchTogether
      if (!state.sourceUrl) return

      // 观众端必须与 applySourceToVideo 同源（resolveViewerEffectiveState），否则重载会把本地覆盖源换成广播源导致引擎翻转
      const effectiveState = await resolveViewerEffectiveState(state, {
        forceDirectRefresh,
      })

      suppressEventsRef.current = true
      useRoomStore.getState().setReloadingState(true, snapshot.currentTime)
      try {
        await forceReload(
          video,
          toPlayerSource(effectiveState, snapshot.currentTime)
        )
        await restoreSnapshot(video, snapshot)
      } catch (err) {
        console.error('[useVideoSource] 重载视频源失败:', err)
        message.error(err instanceof Error ? err.message : t('视频重载失败'))
      } finally {
        suppressEventsRef.current = false
        setAttachProgress(null)
        useRoomStore.getState().setReloadingState(false, null)
      }
    },
    [forceReload, resolveViewerEffectiveState, suppressEventsRef]
  )
  // 同步 reloadVideo 稳定引用，供播放期 token 过期自愈调用
  useEffect(() => {
    reloadVideoRef.current = reloadVideo
  }, [reloadVideo])

  // seek 到已被清理的缓冲位置会卡死；调 executeSeek → 引擎 seekTo，不重建 MediaSource
  // 仅对 MSE 流生效，普通 mp4 由浏览器原生处理；seek 失败经 onSeekFailed → reloadVideo
  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    const isReloadingRef = { current: false }

    const handleSeeking = () => {
      if (suppressEventsRef.current) {
        return
      }

      // 不在此处检查锁：锁占用期间的 seek 目标由 executeSeek 记录，释放后接续处理（连续拖拽不丢目标）
      const targetTime = video.currentTime
      const state = useRoomStore.getState().watchTogether

      void executeSeek({
        video,
        targetTime,
        state,
        seekTo,
        suppressEventsRef,
        isReloadingRef,
        onSeekFailed: (targetVideo) => reloadVideo(targetVideo),
      })
    }

    video.addEventListener('seeking', handleSeeking)
    return () => {
      video.removeEventListener('seeking', handleSeeking)
    }
  }, [videoRef, seekTo, suppressEventsRef, reloadVideo])

  return {
    applySourceToVideo,
    cleanupMedia,
    restoredRef,
    seekTo,
    reloadVideo,
    attachProgress,
  }
}
