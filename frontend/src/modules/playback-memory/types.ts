/**
 * 播放记忆模块类型，对应后端 PlaybackStateDto，复用 sync-playback 的 WatchTogetherState
 */
import type { WatchTogetherState } from '@/modules/sync-playback/types'

/**
 * 服务器心跳事件 payload，每 2s 广播一次，携带推算后的权威播放状态
 */
export interface ServerHeartbeatPayload {
  roomId: string
  state: WatchTogetherState
  /** 房主在线状态（服务器随心跳持续下发，驱动观众自主控制模式判定） */
  hostOnline?: boolean
}

/**
 * 请求状态 ack，后端 PlaybackMemoryHandler 处理 watch-together-request-state 时返回
 */
export interface RequestStateAckData {
  /** 推算后的播放状态，若房间无播放状态则为 null */
  state: WatchTogetherState | null
  /** 服务器应答时刻（Unix 毫秒），用于估算时钟偏移 */
  serverTs?: number
  /**
   * 房主在线状态，与一起听 get-state 的 hostOnline 对齐
   * false = 观众在房主离线后才加入或刷新，直接进入自主控制模式
   */
  hostOnline?: boolean
}

/**
 * 观众自检 ack（CHECK_STATUS）
 * needsSync=true 时携带服务器权威状态供观众校正，false 表示本地在容差内
 */
export interface CheckStatusAckData {
  needsSync: boolean
  /** 服务器权威推算状态（仅 needsSync=true 时存在） */
  state?: WatchTogetherState
  /** 服务器应答时刻（Unix 毫秒），用于估算时钟偏移 */
  serverTs?: number
}
