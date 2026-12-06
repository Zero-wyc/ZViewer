/**
 * 同步播放模块公共 API：对外是编排 hook、子 hook、纯函数服务与常量
 */

export { useHostSync } from './hooks/useHostSync'
export type { UseHostSyncOptions, UseHostSyncReturn } from './hooks/useHostSync'

export { useViewerSync } from './hooks/useViewerSync'
export type {
  UseViewerSyncOptions,
  UseViewerSyncReturn,
} from './hooks/useViewerSync'

export { useHostBroadcast } from './hooks/useHostBroadcast'
export type {
  UseHostBroadcastOptions,
  UseHostBroadcastReturn,
} from './hooks/useHostBroadcast'

export { useViewerStateSync } from './hooks/useViewerStateSync'
export type {
  UseViewerStateSyncOptions,
  UseViewerStateSyncReturn,
} from './hooks/useViewerStateSync'

export { useHostStateRequest } from './hooks/useHostStateRequest'
export type {
  UseHostStateRequestOptions,
  UseHostStateRequestReturn,
} from './hooks/useHostStateRequest'

export { useVideoEventBindings } from './hooks/useVideoEventBindings'
export type {
  UseVideoEventBindingsOptions,
  UseVideoEventBindingsReturn,
} from './hooks/useVideoEventBindings'

export { useHostHeartbeat } from './hooks/useHostHeartbeat'
export type {
  UseHostHeartbeatOptions,
  UseHostHeartbeatReturn,
} from './hooks/useHostHeartbeat'

export { useViewerList } from './hooks/useViewerList'
export type {
  UseViewerListOptions,
  UseViewerListReturn,
} from './hooks/useViewerList'

export { useTrackSync } from './hooks/useTrackSync'
export type {
  UseTrackSyncOptions,
  UseTrackSyncReturn,
} from './hooks/useTrackSync'

export { useVideoSource } from './hooks/useVideoSource'
export type {
  UseVideoSourceOptions,
  UseVideoSourceReturn,
} from './hooks/useVideoSource'

export { safePlay } from './safePlay'
export type { SafePlayOptions } from './safePlay'

export {
  buildStateFromVideo,
  isStateEqual,
  getAdaptiveSeekThreshold,
  shouldSeekToHost,
  isInBufferedRange,
  isMseStream,
  executeSeek,
  seekToResumeTime,
} from './services'
export type { ExecuteSeekParams, ResumeSeekOptions } from './services'

export { SOCKET_EVENT } from './constants'
export type {
  SourceType,
  VideoFormat,
  WatchTogetherState,
  ControlAction,
  ControlPayload,
  StatePayload,
  HeartbeatPayload,
  ViewerJoinedPayload,
  ViewerLeftPayload,
  TrackType,
  TrackChangePayload,
  TrackChangeHandler,
} from './types'
