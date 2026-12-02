/**
 * 统一 seek 入口：不重建 MediaSource，调引擎 seekTo 做窗口化清理与 Range 下载
 * 房主本地、观众跟随、控制指令都走这里；锁被占用时记录最新目标，锁释放后接续处理
 * MSE seek 不可恢复失败时回调 onSeekFailed，由上层 forceReload
 */
import type { MutableRefObject } from 'react'
import type { WatchTogetherState } from '../types'
import { useRoomStore } from '@/store/roomStore'
import {
  getGapFromLiveEdge,
  isInBufferedRange,
  isMseStream,
  FORWARD_BUFFER_TOLERANCE_SEC,
} from './seek-strategy'

/**
 * seekTo 返回结果
 * needReload 为 true 表示遇到不可恢复错误（video.error、InvalidStateError），需上层 forceReload；
 * 正常 abort、superseded 与非 MSE 流为 false
 */
export interface SeekToResult {
  success: boolean
  needReload?: boolean
  /** true 表示另一个执行流正在对同一 video 执行 MSE seek（本次未执行） */
  busy?: boolean
  message?: string
}

export interface ExecuteSeekParams {
  video: HTMLVideoElement
  targetTime: number
  /** 当前播放状态（用于判断是否 MSE 流） */
  state: WatchTogetherState
  /** 调用引擎 seekTo */
  seekTo: (video: HTMLVideoElement, targetTime: number) => Promise<SeekToResult>
  /** 事件抑制 ref */
  suppressEventsRef: MutableRefObject<boolean>
  /** seek 并发锁 */
  isReloadingRef: MutableRefObject<boolean>
  /** MSE seek 失败时调用（如 video.error），上层用 forceReload 重新加载 */
  onSeekFailed?: (video: HTMLVideoElement, targetTime: number) => Promise<void>
}

/**
 * 锁占用期间到达的待处理 seek 目标，按 video 记录且只保留最新值
 * 连续拖拽时锁内到达的目标不丢弃，由持锁流完成后接续，避免停在无数据的位置
 */
const pendingSeekTargets = new WeakMap<HTMLVideoElement, number>()

/** 设置 currentTime，异常忽略 */
function setCurrentTimeSafe(video: HTMLVideoElement, time: number): void {
  try {
    video.currentTime = time
  } catch {
    /* 元素已卸载时赋值会抛异常 */
  }
}

/**
 * 统一 seek 入口
 *
 * 非 MSE 流、目标已在缓冲内、目标紧贴活动缓冲边缘（缺口 ≤ FORWARD_BUFFER_TOLERANCE_SEC）
 * 三种情况返回 false，由调用方执行普通 seek；其余调用 seekTo 做 MSE Range seek，
 * 失败时按 needReload 决定回调 onSeekFailed 还是回退普通 seek
 *
 * @returns true 表示已处理，false 表示调用方应执行普通 seek
 */
export async function executeSeek(params: ExecuteSeekParams): Promise<boolean> {
  const {
    video,
    targetTime,
    state,
    seekTo,
    suppressEventsRef,
    isReloadingRef,
    onSeekFailed,
  } = params

  // 锁被占用时记录最新目标，调用方不要再设置 currentTime
  if (isReloadingRef.current) {
    pendingSeekTargets.set(video, targetTime)
    return true
  }

  if (!isMseStream(state) || !state.sourceUrl) return false

  if (isInBufferedRange(video, targetTime)) return false

  // 紧贴活动缓冲边缘时等顺序下载补上，缺口过大才值得做 MSE Range seek
  const liveGap = getGapFromLiveEdge(video, targetTime)
  if (liveGap !== null && liveGap <= FORWARD_BUFFER_TOLERANCE_SEC) {
    return false
  }

  /** 执行一次 MSE seek（含失败兜底），返回 true 表示已处理 */
  const attemptMseSeek = async (target: number): Promise<boolean> => {
    useRoomStore.getState().setReloadingState(true, target)
    try {
      const result = await seekTo(video, target)
      if (result.success) {
        return true
      }
      // 另一个执行流正在对同一 video 做 MSE seek：把目标挂到共享队列由其接续，
      // 不能走失败兜底，否则会把进度拉回旧目标
      if (result.busy) {
        pendingSeekTargets.set(video, target)
        return true
      }
      // 正常 abort 或 superseded 时回退普通 seek，不触发 forceReload
      if (!result.needReload) {
        setCurrentTimeSafe(video, target)
        return false
      }
      // 不可恢复错误交给上层 forceReload，重建 DASH 引擎实例
      if (onSeekFailed) {
        console.warn(
          '[seek-service] MSE seek 不可恢复失败，调用 forceReload 重新加载:',
          result.message
        )
        await onSeekFailed(video, target)
        return true
      }
      // 没有 onSeekFailed 回调时回退普通 seek
      setCurrentTimeSafe(video, target)
      return false
    } catch (err) {
      console.error('[seek-service] MSE seek 异常:', err)
      // 异常时也尝试 forceReload，可能是未预期的错误
      if (onSeekFailed) {
        try {
          await onSeekFailed(video, target)
          return true
        } catch (reloadErr) {
          console.error('[seek-service] forceReload 也失败:', reloadErr)
        }
      }
      setCurrentTimeSafe(video, target)
      return false
    }
  }

  isReloadingRef.current = true
  suppressEventsRef.current = true
  // 清掉上次兜底 break 时残留的目标，只接受本次锁期间到达的新目标
  pendingSeekTargets.delete(video)
  useRoomStore.getState().setReloadingState(true, targetTime)

  let handled = false
  let currentTarget = targetTime
  try {
    for (;;) {
      const ok = await attemptMseSeek(currentTarget)
      handled = handled || ok
      if (!ok) break

      // 锁期间到达的新目标（连续拖拽）
      const pending = pendingSeekTargets.get(video)
      if (pending === undefined) break
      pendingSeekTargets.delete(video)
      if (Math.abs(pending - currentTarget) < 0.5) break

      currentTarget = pending
      // 新目标已在缓冲内（例如回到刚填好的区域），普通 seek 后结束
      if (isInBufferedRange(video, currentTarget)) {
        setCurrentTimeSafe(video, currentTarget)
        handled = true
        break
      }
      // 新目标紧贴活动缓冲边缘，普通 seek 等下载补上后结束
      const pendingGap = getGapFromLiveEdge(video, currentTarget)
      if (pendingGap !== null && pendingGap <= FORWARD_BUFFER_TOLERANCE_SEC) {
        setCurrentTimeSafe(video, currentTarget)
        handled = true
        break
      }
      // 否则继续循环，对新目标再执行一次 MSE seek
    }
  } finally {
    isReloadingRef.current = false
    suppressEventsRef.current = false
    useRoomStore.getState().setReloadingState(false, null)
    // MSE seek 期间的 seeked 事件被抑制，不广播也不更新播放记忆，
    // 房主断线后外推的基线会停在 seek 前的进度。这里补发一次走正常广播链
    if (handled) {
      video.dispatchEvent(new Event('seeked'))
    }
  }
  return handled
}
