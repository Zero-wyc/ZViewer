/**
 * 状态构建与比较的纯函数
 */
import type { WatchTogetherState } from '../types'

/**
 * Restore a complete wire snapshot without keeping the previous film's fields.
 * Socket.IO omits undefined properties, so keys cleared in a diff disappear;
 * the snapshot is authoritative, and missing keys are materialized as undefined
 * because roomStore's setter shallow-merges partial progress updates.
 */
export function restoreStateSnapshot(
  current: WatchTogetherState,
  snapshot: WatchTogetherState
): WatchTogetherState {
  const cleared = Object.fromEntries(
    Object.keys(current).map((key) => [key, undefined])
  )
  const sameSource =
    current.sourceUrl === snapshot.sourceUrl &&
    current.sourceType === snapshot.sourceType
  return {
    ...cleared,
    ...snapshot,
    duration: snapshot.duration ?? 0,
    // Older hosts omit these policies. Keep them only for the same source;
    // a different film must never inherit them.
    playsvideoEnabled:
      snapshot.playsvideoEnabled ??
      (sameSource ? current.playsvideoEnabled : undefined),
    noProxyFallback:
      snapshot.noProxyFallback ??
      (sameSource ? current.noProxyFallback : undefined),
  }
}

/**
 * 从 video 元素与 store 状态构建完整 WatchTogetherState
 *
 * 播放字段优先读 video 实时值，源字段与 duration 读 store
 * duration 必须用 store 的权威值：MSE seek 与片段缓冲期间 video.duration
 * 可能只报当前片段时长，用它覆盖会让控制栏总时长错误并广播给观众
 *
 * @param video video 元素，null 时回退到 store 状态
 * @param storeState roomStore 中的 watchTogether 状态
 */
export function buildStateFromVideo(
  video: HTMLVideoElement | null,
  storeState: WatchTogetherState
): WatchTogetherState {
  const hasLoadedSource = !!video && video.currentSrc !== ''
  return {
    sourceUrl: storeState.sourceUrl,
    sourceType: storeState.sourceType,
    audioUrl: storeState.audioUrl,
    format: storeState.format,
    videoCodec: storeState.videoCodec,
    audioCodec: storeState.audioCodec,
    cid: storeState.cid,
    isPlaying: hasLoadedSource ? !video!.paused : storeState.isPlaying,
    currentTime: hasLoadedSource ? video!.currentTime : storeState.currentTime,
    playbackRate: hasLoadedSource
      ? video!.playbackRate
      : storeState.playbackRate,
    // duration 保持 store 权威值，不用 video.duration 覆盖
    duration: storeState.duration,
    currentQn: storeState.currentQn,
    acceptQuality: storeState.acceptQuality,
    headers: storeState.headers,
    isPreview: storeState.isPreview,
    previewTitle: storeState.previewTitle,
    // 透传房主 CLI 标记，观众据此决定是否强制走 MP4
    hostCliEnabled: storeState.hostCliEnabled,
    // 透传缓冲模式标记：缺了它观众会回退 URL 播放，破坏缓冲模式一致性
    bufferMode: storeState.bufferMode,
    playsvideoEnabled: storeState.playsvideoEnabled,
    noProxyFallback: storeState.noProxyFallback,
    // 透传直播标记，观众据此跳过 seek 与进度校正
    isLive: storeState.isLive,
    // 直播线路属于播放源属性，全房间必须一致
    liveDirect: storeState.liveDirect,
  }
}

/**
 * 增量状态合并：把变化的字段合到当前完整 state 上
 *
 * @param current 当前完整 state
 * @param diff 增量字段
 * @returns 合并后的新对象，不修改入参
 */
export function mergeStateDiff(
  current: WatchTogetherState,
  diff: Partial<WatchTogetherState>
): WatchTogetherState {
  return { ...current, ...diff }
}

/**
 * 计算两个状态之间变化的字段，用于增量广播
 * acceptQuality 数组不做深度细化，等价判断已由 isStateEqual 完成
 *
 * @param prev 前一个状态，null 时完整发送
 * @param next 当前状态
 * @returns 只含变化字段的对象，无变化时为空对象
 */
export function computeStateDiff(
  prev: WatchTogetherState | null,
  next: WatchTogetherState
): Partial<WatchTogetherState> {
  if (!prev) return next // 首次广播完整发送

  const diff: Partial<WatchTogetherState> = {}
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<
    keyof WatchTogetherState
  >

  for (const key of keys) {
    if (prev[key] !== next[key]) {
      ;(diff as Record<string, unknown>)[key as string] = next[key]
    }
  }

  return diff
}

/**
 * 两个状态是否等价，等价则跳过广播
 * currentTime 差异小于 2s 视为相同（与 STATE_BROADCAST_TIME_THRESHOLD 对齐），
 * acceptQuality 按引用、长度与 qn 字段比较
 *
 * @param a 上次广播的状态，null 表示首次，总是不等价
 * @param b 当前状态
 */
export function isStateEqual(
  a: WatchTogetherState | null,
  b: WatchTogetherState
): boolean {
  if (!a) return false
  if (a === b) return true

  // 源字段
  if (
    a.sourceUrl !== b.sourceUrl ||
    a.sourceType !== b.sourceType ||
    a.audioUrl !== b.audioUrl ||
    a.format !== b.format ||
    a.videoCodec !== b.videoCodec ||
    a.audioCodec !== b.audioCodec ||
    a.cid !== b.cid ||
    a.noProxyFallback !== b.noProxyFallback ||
    (a.isLive === true) !== (b.isLive === true) ||
    (a.liveDirect === true) !== (b.liveDirect === true) ||
    (a.playsvideoEnabled !== false) !== (b.playsvideoEnabled !== false)
  ) {
    return false
  }

  // 播放字段
  if (
    a.isPlaying !== b.isPlaying ||
    a.playbackRate !== b.playbackRate ||
    a.duration !== b.duration
  ) {
    return false
  }

  // currentTime 允许 2s 内差异，进度校正交给定时心跳
  if (Math.abs(a.currentTime - b.currentTime) > 2) return false

  // B站 清晰度字段
  if (a.currentQn !== b.currentQn) return false

  // acceptQuality 浅比较
  const aqA = a.acceptQuality
  const aqB = b.acceptQuality
  if (aqA === aqB) return true
  if (!aqA || !aqB || aqA.length !== aqB.length) return false
  for (let i = 0; i < aqA.length; i++) {
    if (aqA[i].id !== aqB[i].id || aqA[i].label !== aqB[i].label) return false
  }

  // 预览字段
  if (a.isPreview !== b.isPreview || a.previewTitle !== b.previewTitle) {
    return false
  }

  // 缓冲模式变化要广播，影响观众是否触发缓存下载
  if (a.bufferMode !== b.bufferMode) return false

  // 房主 CLI 标记变化要广播，影响观众是否强制走 MP4
  if (a.hostCliEnabled !== b.hostCliEnabled) return false

  return true
}
