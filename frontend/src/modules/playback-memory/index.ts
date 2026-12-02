/**
 * 播放记忆模块公共 API：播放进度由服务器持久化，房主刷新或离线后观众继续播放，B站 URL 过期时暂停并提示
 */
export { useServerHeartbeat, usePlaybackStateRequest } from './hooks'
export type {
  UseServerHeartbeatOptions,
  UseServerHeartbeatReturn,
  UsePlaybackStateRequestOptions,
  UsePlaybackStateRequestReturn,
} from './hooks'

export {
  estimateCurrentTime,
  isPlaybackEnded,
  isBilibiliUrlExpired,
  isVideoErrorFromExpiry,
  isVideoSourceExpired,
} from './services'

export type {
  ServerHeartbeatPayload,
  RequestStateAckData,
  CheckStatusAckData,
} from './types'
