/**
 * 将 PlayerSource 应用到 video：选引擎、attach、清理，所有操作走同一条 Promise 队列
 * appliedSourceUrl 避免同一源重复加载，forceReload 合并为最新一次
 * attach 期错误抛给调用方，播放期错误经 options.onPlaybackError 回调
 */
import { useCallback, useEffect, useRef } from 'react'
import type { RefObject, MutableRefObject } from 'react'
import { selectEngine, shouldUsePlaysVideo } from '../engine-selector'
import { resetVideoElement, formatVideoLoadError } from '../utils'
import {
  resolveProxyUrl,
  isLocalUrl,
  isRelativeUrl,
} from '../services/url-proxy'
import type {
  PlayerSource,
  PlayerController,
  EngineAttachResult,
  EngineType,
} from '../types'
import { refreshAccessToken } from '@/lib/api'
import {
  isBrowserPlayableFormat,
  getUnsupportedFormatMessage,
} from '@/lib/mediaFormat'
import { t } from '@/i18n'

function mediaPolicyKey(source: PlayerSource): string {
  // 引擎选择、路由与 MSE 合并都依赖这些字段：同 URL 但音频轨/格式/编码/直播标记变了也必须重挂载
  return JSON.stringify([
    source.playsvideoEnabled !== false,
    source.noProxyFallback === true,
    source.format ?? '',
    source.audioUrl ?? '',
    source.videoCodec ?? '',
    source.audioCodec ?? '',
    source.isLive === true,
    source.liveDirect === true,
  ])
}

/** 仅本站 API（/api/ 或同源）的 401/403 才可能是 token 过期，第三方 403 刷新无意义 */
function isAuthExpiredError(err: unknown, source: PlayerSource): boolean {
  let routed: string
  try {
    routed = resolveProxyUrl(source.url, source.headers, source.format, {
      noProxyFallback: source.noProxyFallback === true,
    })
  } catch {
    return false
  }
  if (!isRelativeUrl(routed) && !isLocalUrl(routed)) return false
  const msg = err instanceof Error ? err.message : String(err)
  return /\b(401|403)\b/.test(msg)
}

/**
 * video 级活跃引擎会话登记：video 可能被多个 usePlayerSource 实例并发 attach，
 * 旧会话无人终结会与新会话交替出声；同一 video 只保留发起序号最大的会话
 */
let engineSessionSeq = 0

interface ActiveEngineSession {
  seq: number
  /** 引擎清理函数，once 包装后重复 dispose 幂等 */
  dispose: () => void
}

const activeEngineSessions = new WeakMap<
  HTMLVideoElement,
  ActiveEngineSession
>()

/** once 包装：清理函数可能被登记终结与本实例 cleanup 各调用一次 */
function onceDispose(dispose: (() => void) | undefined): () => void {
  let called = false
  return () => {
    if (called) return
    called = true
    try {
      dispose?.()
    } catch {
      /* ignore */
    }
  }
}

/** video 级活跃引擎类型，供统计面板查询；WeakMap 随元素回收 */
const activeEngineTypes = new WeakMap<HTMLVideoElement, EngineType>()

/** 读取 video 元素当前活跃引擎的类型（统计面板用），无活跃会话返回 null */
export function getActiveEngineType(
  video: HTMLVideoElement | null
): EngineType | null {
  if (!video) return null
  return activeEngineTypes.get(video) ?? null
}

/** 终结登记在 video 上的其他来源引擎会话（跨实例互斥） */
function terminateForeignEngineSession(video: HTMLVideoElement): void {
  const prev = activeEngineSessions.get(video)
  if (prev) {
    activeEngineSessions.delete(video)
    // 同步清掉引擎类型登记：该 video 的引擎已被终结
    activeEngineTypes.delete(video)
    try {
      prev.dispose()
    } catch {
      /* ignore */
    }
  }
}

export interface UsePlayerSourceOptions {
  videoRef: RefObject<HTMLVideoElement | null>
  /** 播放期错误回调；调用方负责展示，B站源错误由其重载链路处理 */
  onPlaybackError?: (err: Error) => void
  /** attach 进度回调，被新加载取代的 attach 不再回调 */
  onAttachProgress?: (stage: string, detail?: string) => void
}

export interface UsePlayerSourceReturn {
  /**
   * 把媒体源应用到 video：同源去重、格式预检、切换前清理旧引擎
   *
   * @returns metadata 就绪（readyState >= 1）后 resolve
   */
  attachSource: (video: HTMLVideoElement, source: PlayerSource) => Promise<void>
  /** 清理 blobUrl 与引擎资源 */
  cleanup: () => void
  /** 当前已应用的 sourceUrl（去重与 seek-to-unbuffered 用） */
  appliedSourceUrlRef: MutableRefObject<string | null>
  /** 引擎控制器，供外部 seekTo；使用 PlayerController 抽象 */
  playerRef: MutableRefObject<PlayerController | null>
  /**
   * seek 到目标时间，不重建 MediaSource；needReload 表示需要上层 forceReload
   */
  seekTo: (
    video: HTMLVideoElement,
    targetTime: number
  ) => Promise<{
    success: boolean
    needReload?: boolean
    message?: string
  }>
  /** 强制重新 attach，调用方可用 source.startTime 指定起播位置 */
  forceReload: (video: HTMLVideoElement, source: PlayerSource) => Promise<void>
}

export function usePlayerSource(
  options: UsePlayerSourceOptions
): UsePlayerSourceReturn {
  const blobUrlRef = useRef<string | null>(null)
  // 当前实例活跃引擎会话的登记条目（video + 序号 + once 包装的清理函数）
  const engineCleanupRef = useRef<
    | (ActiveEngineSession & {
        video: HTMLVideoElement
      })
    | null
  >(null)
  const appliedSourceUrlRef = useRef<string | null>(null)
  const appliedMediaPolicyRef = useRef<string | null>(null)
  const playerRef = useRef<PlayerController | null>(null)
  // 播放期 error 监听器清理（新 attach 前移除旧的，防累积）
  const playbackErrorCleanupRef = useRef<(() => void) | null>(null)
  // 串行操作队列：所有 attach / reload 依次执行，杜绝并发互相 abort
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  // forceReload 合并：多次调用只执行最新 source 的一次重载
  const pendingReloadRef = useRef<PlayerSource | null>(null)
  const reloadScheduledRef = useRef(false)
  // attachInner 的稳定自引用，供 token 刷新后递归重试
  const attachInnerRef = useRef<
    (
      video: HTMLVideoElement,
      source: PlayerSource,
      authRetried?: boolean
    ) => Promise<void>
  >(async () => {})
  // 播放期错误回调的稳定引用（调用方可能每次渲染传入新函数）
  const onPlaybackErrorRef = useRef(options.onPlaybackError)
  // attach 进度回调的稳定引用（同上）
  const onAttachProgressRef = useRef(options.onAttachProgress)
  // 卸载标记：切换影片时面板整体重挂载，旧 attach 卸载后完成会把引擎挂到游离 video 上持续出声
  const mountedRef = useRef(true)
  // attach 世代：cleanup 时递增；await 期间世代变化表示本次已被取代，静默退出
  const attachEpochRef = useRef(0)

  useEffect(() => {
    onPlaybackErrorRef.current = options.onPlaybackError
  }, [options.onPlaybackError])

  useEffect(() => {
    onAttachProgressRef.current = options.onAttachProgress
  }, [options.onAttachProgress])

  /** 将操作排入串行队列（前驱无论成败都继续执行） */
  const enqueue = useCallback(<T>(task: () => Promise<T>): Promise<T> => {
    const run = queueRef.current.then(task, task)
    queueRef.current = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }, [])

  const cleanup = useCallback(() => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current)
      blobUrlRef.current = null
    }
    // 移除播放期 error 监听器（换源/清理时不再需要）
    if (playbackErrorCleanupRef.current) {
      playbackErrorCleanupRef.current()
      playbackErrorCleanupRef.current = null
    }
    const registered = engineCleanupRef.current
    engineCleanupRef.current = null
    if (registered) {
      try {
        // 引擎 cleanup 内部中断下载并释放资源，异常不能阻断后续 attach
        registered.dispose()
      } catch {
        /* ignore */
      }
      // 解除登记：仅当登记表里仍是本会话（被后继会话终结覆盖时不误删）
      const active = activeEngineSessions.get(registered.video)
      if (active && active.seq === registered.seq) {
        activeEngineSessions.delete(registered.video)
        // 类型登记同步清除
        activeEngineTypes.delete(registered.video)
      }
    }
    playerRef.current = null
    // 清空已应用标记，否则清理后重播同一 URL 会被去重跳过而黑屏
    appliedSourceUrlRef.current = null
    appliedMediaPolicyRef.current = null
    // 世代递增，进行中的 attach 据此静默退出
    attachEpochRef.current++
  }, [])

  /**
   * attach 结果落地：卸载时立即销毁引擎，否则登记会话、控制器与引擎类型
   *
   * @returns false 表示组件已卸载或被更新会话取代
   */
  const applyAttachResult = useCallback(
    (
      result: EngineAttachResult,
      video: HTMLVideoElement,
      sessionSeq: number,
      engineType: EngineType
    ): boolean => {
      if (!mountedRef.current) {
        try {
          result.cleanup?.()
        } catch {
          /* ignore */
        }
        // 元素已脱离 DOM，残留 src 被迟到 play() 唤醒会成为幽灵声源，pause + reset
        try {
          video.pause()
        } catch {
          /* ignore */
        }
        resetVideoElement(video)
        return false
      }
      // 本会话 attach 期间已有更新的会话登记，主动让位
      const active = activeEngineSessions.get(video)
      if (active && active.seq > sessionSeq) {
        try {
          result.cleanup?.()
        } catch {
          /* ignore */
        }
        return false
      }
      if (active) {
        // 清理序号更小的残留条目
        activeEngineSessions.delete(video)
        try {
          active.dispose()
        } catch {
          /* ignore */
        }
      }
      if (result.blobUrl) {
        blobUrlRef.current = result.blobUrl
      }
      const dispose = onceDispose(result.cleanup)
      engineCleanupRef.current = { video, seq: sessionSeq, dispose }
      activeEngineSessions.set(video, { seq: sessionSeq, dispose })
      // 登记活跃引擎类型（统计面板经 getActiveEngineType 读取）
      activeEngineTypes.set(video, engineType)
      playerRef.current = result.player ?? null
      return true
    },
    []
  )

  /** attach 成功后注册播放期 error 监听，失败直接提示，无回退链 */
  const registerPlaybackErrorWatch = useCallback(
    (video: HTMLVideoElement, watchedSource: PlayerSource) => {
      const onVideoError = () => {
        // 源已被后续操作切换：本监听器过期，静默自移除
        if (appliedSourceUrlRef.current !== watchedSource.url) return
        video.removeEventListener('error', onVideoError)
        if (playbackErrorCleanupRef.current === removeListener) {
          playbackErrorCleanupRef.current = null
        }
        const reason = formatVideoLoadError(video.error?.code)

        // 无恢复路径：直接提示（直链模式给出更具体的修复指引）
        if (watchedSource.noProxyFallback) {
          onPlaybackErrorRef.current?.(
            new Error(
              t('直链播放中断：{{reason}}。可尝试重载或重新添加影片', {
                reason,
              })
            )
          )
        } else {
          onPlaybackErrorRef.current?.(
            new Error(t('播放中断：{{reason}}。可尝试重载影片', { reason }))
          )
        }
      }
      const removeListener = () => {
        video.removeEventListener('error', onVideoError)
      }
      // 移除旧监听（连续 attach / 重挂载场景，防累积）
      playbackErrorCleanupRef.current?.()
      video.addEventListener('error', onVideoError)
      playbackErrorCleanupRef.current = removeListener
    },
    []
  )

  /** attach 内部实现，不进队列；先 cleanup、再 reset、最后 attach */
  const attachInner = useCallback(
    async (
      video: HTMLVideoElement,
      source: PlayerSource,
      authRetried = false
    ): Promise<void> => {
      const previousUrl = appliedSourceUrlRef.current
      const previousMediaPolicy = appliedMediaPolicyRef.current
      // 世代基准取 cleanup 之后的值
      let epoch = -1
      try {
        // cleanup 会清空 appliedSourceUrlRef，新源标记必须在 cleanup 之后写入
        cleanup()
        // 终结其他实例登记在 video 上的会话，防止双引擎同时出声
        terminateForeignEngineSession(video)
        // 本会话发起序号，后发起者赢
        const sessionSeq = ++engineSessionSeq
        epoch = attachEpochRef.current
        // 浅拷贝注入进度回调，被取代的 attach 不再回调
        const sourceWithProgress: PlayerSource =
          onAttachProgressRef.current != null
            ? {
                ...source,
                onAttachProgress: (stage, detail) => {
                  if (attachEpochRef.current === epoch) {
                    onAttachProgressRef.current?.(stage, detail)
                  }
                },
              }
            : source
        resetVideoElement(video)
        appliedSourceUrlRef.current = source.url
        appliedMediaPolicyRef.current = mediaPolicyKey(source)
        // playsvideo 由 shouldUsePlaysVideo 决定；开启后 MKV/avi/ts/wmv 走管线，失败不回退原生
        const engine = selectEngine(sourceWithProgress)
        try {
          const result = await engine.attach(video, sourceWithProgress)
          if (attachEpochRef.current !== epoch) {
            // 等待期间被取代，释放引擎并静默退出
            try {
              result.cleanup?.()
            } catch {
              /* ignore */
            }
            return
          }
          if (!applyAttachResult(result, video, sessionSeq, engine.type)) return
        } catch (err) {
          if (attachEpochRef.current !== epoch) {
            // 被取代后不刷新 token、不回退、不回滚标记
            return
          }
          // 媒体 URL 内嵌 token 过期，刷新后重试一次；authRetried 防死循环
          if (isAuthExpiredError(err, sourceWithProgress) && !authRetried) {
            const refreshed = await refreshAccessToken()
            if (refreshed) {
              // 刷新期间被取代，放弃重试，新会话自会取源
              if (attachEpochRef.current !== epoch) return
              console.warn(
                '[usePlayerSource] 媒体请求鉴权失效，token 已刷新，重试 attach'
              )
              return attachInnerRef.current(video, sourceWithProgress, true)
            }
          }
          if (engine.type === 'playsvideo') {
            // playsvideo 失败不回退原生，避免无声或再次解码失败，直接抛错由调用方提示
            throw new Error(
              t(
                '浏览器转码引擎（playsvideo）播放失败：{{value}}，可尝试重载影片',
                { value: err instanceof Error ? err.message : String(err) }
              ),
              { cause: err }
            )
          }
          throw err
        }

        // attach 成功后注册播放期 error 监听
        registerPlaybackErrorWatch(video, sourceWithProgress)
      } catch (err) {
        // 等待期间被取代，静默退出且不回滚标记
        if (attachEpochRef.current !== epoch) return
        // 加载失败时回滚 appliedSourceUrlRef，允许下次重试
        appliedSourceUrlRef.current = previousUrl
        appliedMediaPolicyRef.current = previousMediaPolicy
        throw err
      }
    },
    [cleanup, applyAttachResult, registerPlaybackErrorWatch]
  )
  // 同步稳定自引用，供 token 刷新重试递归调用
  useEffect(() => {
    attachInnerRef.current = attachInner
  }, [attachInner])

  // 卸载时清理引擎并暂停游离 video：React 已将其移出 DOM，浏览器不会因此停止播放
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const video = options.videoRef.current
      if (video) {
        try {
          video.pause()
        } catch {
          /* ignore */
        }
      }
      cleanup()
      if (video) {
        resetVideoElement(video)
      }
    }
    // cleanup 稳定，videoRef 卸载时读取一次即弃
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const attachSource = useCallback(
    async (video: HTMLVideoElement, source: PlayerSource) => {
      if (!source.url) {
        return
      }

      // 同源但中转或引擎策略改变时仍须重挂载
      if (
        appliedSourceUrlRef.current === source.url &&
        appliedMediaPolicyRef.current === mediaPolicyKey(source)
      ) {
        return
      }

      // 浏览器原生仅支持 mp4/webm/mov/mkv；ts 可由 playsvideo 重封装，avi/wmv 不在接管范围
      if (
        source.format &&
        !isBrowserPlayableFormat(source.format) &&
        !shouldUsePlaysVideo(source)
      ) {
        throw new Error(getUnsupportedFormatMessage(source.format))
      }

      await enqueue(async () => {
        // 入队期间可能已被其他操作应用了同一源（如 forceReload），再次去重
        if (
          appliedSourceUrlRef.current === source.url &&
          appliedMediaPolicyRef.current === mediaPolicyKey(source)
        ) {
          return
        }
        await attachInner(video, source)
      })
    },
    [enqueue, attachInner]
  )

  /** 委托引擎 seekTo；没有控制器（非 MSE 流）返回 success: false */
  const seekTo = useCallback(
    async (
      _video: HTMLVideoElement,
      targetTime: number
    ): Promise<{
      success: boolean
      needReload?: boolean
      busy?: boolean
      message?: string
    }> => {
      const player = playerRef.current
      if (!player || !player.isAttached) {
        return { success: false }
      }
      return player.seekTo(targetTime)
    },
    []
  )

  /** 强制重新 attach：入同一队列，执行期间的新请求合并为最新一次 */
  const forceReload = useCallback(
    async (video: HTMLVideoElement, source: PlayerSource) => {
      pendingReloadRef.current = source
      if (reloadScheduledRef.current) return
      reloadScheduledRef.current = true

      try {
        await enqueue(async () => {
          const latest = pendingReloadRef.current ?? source
          pendingReloadRef.current = null
          cleanup()
          resetVideoElement(video)
          await attachInner(video, latest)
        })
      } finally {
        reloadScheduledRef.current = false
        // 执行期间有新的重载请求：继续执行最新 source
        if (pendingReloadRef.current) {
          const next = pendingReloadRef.current
          pendingReloadRef.current = null
          void forceReload(video, next)
        }
      }
    },
    [enqueue, cleanup, attachInner]
  )

  return {
    attachSource,
    cleanup,
    appliedSourceUrlRef,
    playerRef,
    seekTo,
    forceReload,
  }
}
