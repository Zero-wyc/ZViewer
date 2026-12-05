/** Twitch 直播解析结果（后端 /api/stream/resolve-twitch-live） */

export interface TwitchQuality {
  /** 高度（720 / 480…），0 表示仅音频 */
  id: number
  label: string
}

export interface TwitchLiveSource {
  login: string
  displayName: string
  title: string
  /** 与 B站 直播字段对齐：主播昵称 */
  uname: string
  avatar?: string
  /** 直播预览图 */
  cover?: string
  game?: string
  /** 0=未开播 1=直播中 */
  liveStatus: number
  liveTime?: string
  online?: number
  /** Twitch 只有 HLS */
  format: 'hls'
  /** usher 主清单地址（带 sig/token 签名） */
  videoUrl: string
  qualities: TwitchQuality[]
  /** 签名过期时间（Unix 秒） */
  expiresAt?: number
  resolvedUrl?: string
  message?: string
  code?: string
}
