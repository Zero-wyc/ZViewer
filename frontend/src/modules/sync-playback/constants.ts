export const SOCKET_EVENT = {
  /** 房主广播完整播放状态 */
  STATE: 'watch-together-state',
  /** 房主发送控制指令（play/pause/seek/rate） */
  CONTROL: 'watch-together-control',
  /** 观众请求当前播放状态（ack 直返服务器推算状态） */
  REQUEST_STATE: 'watch-together-request-state',
  /**
   * 观众自检：每 10s 上报本地状态，服务端按 ±10s 容差比对，
   * 超限时通过 ack 下发权威进度，作为服务器心跳丢失时的自愈通道
   */
  CHECK_STATUS: 'watch-together-check-status',
  /** 影片列表更新 */
  MOVIE_LIST: 'movie-list',
  /** 当前播放影片变更 */
  CURRENT_MOVIE: 'current-movie',
  /** 请求当前播放影片 */
  REQUEST_CURRENT_MOVIE: 'request-current-movie',
  /** 房主播放预览源（不写入影片列表，直接广播播放状态） */
  PREVIEW_SOURCE: 'preview-source',
  /** 房主心跳：定时广播当前播放进度与播放状态，用于观众端跟随与离线检测 */
  HOST_HEARTBEAT: 'host-heartbeat',
  /**
   * 服务器心跳：房主离线期间由服务器每 2s 广播推算后的播放状态，
   * 观众据此继续播放
   */
  SERVER_HEARTBEAT: 'server-heartbeat',
  /**
   * 统一心跳：房主在线时 source='host'，离线时 source='server'，
   * 观众按 source 区分来源
   */
  SYNC_HEARTBEAT: 'sync-heartbeat',
  /** 观众加入房间通知（后端转发给房主） */
  VIEWER_JOINED: 'viewer-joined',
  /** 观众离开房间通知（后端转发给房主） */
  VIEWER_LEFT: 'viewer-left',
  /** 观众在房间内修改了昵称（后端广播给房间内所有人） */
  VIEWER_RENAMED: 'viewer-renamed',
  /**
   * 轨道切换同步，payload 为 { type: 'danmaku' | 'subtitle', value }
   * danmaku 的 value 是轨道 ID（string）或 null，subtitle 的 value 是轨道索引（number）或 null
   */
  TRACK_CHANGE: 'track-change',
  /** 房主断开连接通知（后端在房主掉线时广播给观众） */
  HOST_DISCONNECTED: 'host-disconnected',
} as const

/**
 * 离散事件后状态广播的节流间隔（毫秒），正常 timeupdate 不触发广播
 */
export const BROADCAST_THROTTLE_MS = 500

/**
 * 观众进度跟随阈值（秒）：本地进度与房主状态差距超过该值时 seek
 * 实际阈值按倍速自适应放大：max(SEEK_FOLLOW_THRESHOLD, playbackRate * 1.5)
 */
export const SEEK_FOLLOW_THRESHOLD = 3

/** 房主 seek 事件防抖间隔（毫秒），避免拖动进度条时频繁广播 */
export const SEEK_DEBOUNCE_MS = 300

/** play/pause 事件防抖间隔（毫秒）。快速切换播放/暂停时避免冗余广播。 */
export const PLAY_PAUSE_DEBOUNCE_MS = 100

/**
 * 房主心跳广播间隔（毫秒），携带完整 state 供观众校正进度并检测离线
 * 观众靠离散事件获得即时响应，心跳只做周期性校正
 */
export const HEARTBEAT_INTERVAL_MS = 5000

/**
 * 房主心跳超时阈值（毫秒），超过即判定房主离线
 * 取 3 倍心跳间隔，避免网络抖动误判
 */
export const HEARTBEAT_TIMEOUT_MS = 15000

/**
 * 观众自检间隔（毫秒）：emit CHECK_STATUS 上报本地状态，服务端超差才纠偏
 * 远大于 2s 的服务器心跳周期，正常情况下几乎不触发
 */
export const CHECK_STATUS_INTERVAL_MS = 10000

/**
 * 状态广播的 currentTime 差异阈值（秒）：仅进度变化且差异小于该值时跳过广播
 * seek 或 isPlaying、playbackRate 变化仍会广播
 */
export const STATE_BROADCAST_TIME_THRESHOLD = 2
