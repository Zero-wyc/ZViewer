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
  /** 是否为往期直播（录播）：true 时 liveStatus=0、duration 有效 */
  isVod?: boolean
  vodId?: string
  /** 往期直播的总时长（秒） */
  duration?: number
  /** 往期直播的开播时间 */
  createdAt?: string
  /** 往期直播的播放量 */
  views?: number
  message?: string
  code?: string
}

/** 搜索结果里的频道（含未开播的） */
export interface TwitchChannelSummary {
  login: string
  displayName: string
  avatar?: string
  description?: string
  live: boolean
  /** 直播标题（未开播时是频道的默认标题） */
  title?: string
  game?: string
  viewers?: number
  /** 直播预览图 */
  preview?: string
  startedAt?: string
  /** 频道规范链接 */
  url: string
}

/** 一条往期直播 */
export interface TwitchVOD {
  id: string
  title: string
  /** 总时长（秒） */
  lengthSeconds: number
  thumbnail?: string
  createdAt?: string
  views?: number
  game?: string
  url: string
}
