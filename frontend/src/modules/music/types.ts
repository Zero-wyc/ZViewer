/**
 * 一起听模块共享类型
 *
 * 事件契约：music:sync-state 房主离散操作；music:host-heartbeat 房主 2s 心跳
 * （服务器基线更新，观众仅在失联时消费）；music:sync-heartbeat 服务器 2s 广播推算状态，
 * 是观众进度的唯一权威来源；music:check-status 观众 10s 自检（±10s 容差）；
 * music:queue-changed 全房间队列广播；music:control-request/response 申请制控制
 */

/** 网易云歌曲（搜索结果条目） */
export interface NcmSong {
  /** 网易云歌曲 ID */
  songId: number
  name: string
  /** 艺术家，多人用 / 拼接 */
  artist: string
  album: string
  cover: string
  /** 时长（毫秒） */
  durationMs: number
  /** 未登录时不可播放 */
  vip: boolean
}

/** 房间播放队列条目（与后端 MusicQueueItemPayload 对齐） */
export interface MusicQueueItem {
  /** 队列条目 ID（后端实体主键） */
  id: number
  /** 所属房间 ID */
  roomId: string
  /** 网易云歌曲 ID */
  songId: number
  name: string
  /** 艺术家，多人用 / 拼接 */
  artist: string
  album: string
  cover: string
  /** 时长（毫秒） */
  durationMs: number
  /** 未登录时不可播放 */
  vip: boolean
  /** 队列内排序序号，小的在前 */
  order: number
  /** 添加者用户名 */
  addedBy: string
  /** B站 条目的 BV 号，此时 songId 恒为 0 */
  biliBvid?: string
  /** B站 条目的分 P cid */
  biliCid?: number
  /** 相关推荐自动追加的标记，显示「推荐」tag，与后端 recommended 字段对齐 */
  recommended?: boolean
}

/**
 * 播放模式：sequence 顺序循环、order 按顺序播放播完即停（B站 推荐连播仅此模式启用）、
 * repeat-one 单曲循环、shuffle 随机洗牌
 */
export type PlayMode = 'sequence' | 'order' | 'repeat-one' | 'shuffle'

/** 房间音乐同步状态（房主广播与心跳共用的状态快照） */
export interface MusicSyncState {
  /** 当前曲目 songId（null 表示未在播放；B站 曲目恒为 null） */
  trackSongId: number | null
  /**
   * 当前曲目完整 key（ncm:<songId> / bili:<bvid>:<cid>），同步的权威字段
   * trackSongId 仅为兼容保留
   */
  trackKey?: string | null
  /** 是否正在播放 */
  isPlaying: boolean
  /** 播放进度（秒） */
  positionSec: number
  /** 播放模式 */
  playMode: PlayMode
  /** 状态生成时间戳（毫秒） */
  updatedAt: number
}

/** 服务器心跳广播 payload（music:sync-heartbeat，source='server'） */
export interface MusicSyncHeartbeatPayload {
  roomId: string
  source: 'server'
  /** 服务器推算的权威状态（positionSec 已按服务器时间轴外推到当前时刻） */
  state: MusicSyncState
  /**
   * 房主在线状态，观众据此持续校正 hostOffline
   * 覆盖观众在房主离线后才加入或刷新、错过 host-disconnected 且 get-state 已过期的情况
   */
  hostOnline?: boolean
}

/** 观众自检上行 payload（music:check-status） */
export interface MusicCheckStatusPayload {
  roomId: string
  /** 观众本地播放进度（秒） */
  positionSec: number
  /** 观众是否正在播放 */
  isPlaying: boolean
  /** 观众发送时刻的 Unix 毫秒时间戳（服务器据此补偿传输延迟） */
  clientTs?: number
}

/** 观众自检 ack 应答数据，与一起看 CheckStatusAckData 同构 */
export interface MusicCheckStatusAckData {
  needsSync: boolean
  /** 服务器当前时间（毫秒） */
  serverTs: number
  /** needsSync=true 时携带服务器权威推算状态 */
  state?: MusicSyncState
}

/** 观众控制申请（观众 → 房主） */
export interface MusicControlRequest {
  /**
   * 申请的动作：addQueue 添加音频到队列（按房主「自动通过」开关决定代理入队或拒绝）；
   * seek 调节进度；playItem 切换到指定条目（载荷同 addQueue 的 item，房主按 key 匹配后代理切歌）；
   * pause/play/next/prev 为直接控制
   */
  action: 'pause' | 'play' | 'next' | 'prev' | 'addQueue' | 'seek' | 'playItem'
  /** seek 申请的目标进度（秒） */
  positionSec?: number
  /** addQueue 申请携带的入队条目（B站/网易云元数据） */
  item?: {
    songId: number
    name: string
    artist: string
    album: string
    cover: string
    durationMs: number
    vip: boolean
    biliBvid?: string
    biliCid?: number
  }
  /** addQueue 申请是否插入当前播放下一首（默认尾部） */
  afterCurrent?: boolean
  /** 申请者 socketId（房主应答时定向回传） */
  from: string
  /** 申请者用户名（房主端提示文案用） */
  username?: string
}

/** 控制申请应答（房主 → 申请者） */
export interface MusicControlResponse {
  /** 是否通过 */
  approved: boolean
  /** 应答的动作 */
  action: MusicControlRequest['action']
  /** 申请者 socketId（回传用于定向应答） */
  from: string
}

/** 网易云登录状态（本地镜像，由 useNcmLogin 维护） */
export interface NcmLoginStatus {
  /** 是否已登录 */
  loggedIn: boolean
  /** 登录账号昵称 */
  nickname?: string
  /** 登录账号头像 */
  avatarUrl?: string
  /** 网易云会员类型（0=未开通 / 10=VIP / 11=黑胶 SVIP） */
  vipType?: number | null
  /** 会员激活标记（0/1；vipType 与实际状态不一致时以此兜底） */
  vipStatus?: number | null
}

/** 网易云 /lyric 原始响应（后端透传结构） */
export interface NcmLyricResponse {
  lrc?: { lyric?: string }
  tlyric?: { lyric?: string }
  /** 罗马音官方字段名；rlyric 为旧命名兜底 */
  romalrc?: { lyric?: string }
  rlyric?: { lyric?: string }
}

/** 网易云 /account 响应（宽松解析 uid） */
export interface NcmAccountResponse {
  data?: { account?: { id?: number } }
  account?: { id?: number }
  profile?: { userId?: number }
}

/** 网易云 /likelist 响应（宽松解析 ids） */
export interface NcmLikelistResponse {
  data?: { ids?: number[] }
  ids?: number[]
}

/** 首页轮播图条目（GET /api/music/ncm/banner → banners[]） */
export interface NcmBannerItem {
  /** 轮播图（ipad 端为 pic，部分端为 imageUrl） */
  pic?: string
  imageUrl?: string
  titleColor?: string
  typeTitle?: string
  targetType?: number
  targetId?: number
  url?: string
}

/** 推荐歌单卡片（GET /personalized?limit=10 → result[]） */
export interface NcmPlaylistCard {
  id: number
  name: string
  picUrl: string
  playCount?: number
}

/** 推荐歌手卡片（GET /top/artists?limit=50 → artists[]，前端随机取 5） */
export interface NcmArtistCard {
  id: number
  name: string
  img1v1Url: string
}

/** 最新专辑卡片（GET /album/new?area=all&limit=10 → albums[]） */
export interface NcmAlbumCard {
  id: number
  name: string
  picUrl: string
  /** 艺人（结构为 { name }，宽松可选） */
  artist?: { name?: string }
}

/** 排行榜卡片（GET /toplist → list[]，取索引 0、3、8、11、15） */
export interface NcmToplistCard {
  id: number
  name: string
  coverImgUrl: string
  updateFrequency?: string
}

/** 最新音乐条目（GET /personal/newsong → data[]） */
export interface NcmNewSongCard {
  id: number
  name: string
  picUrl: string
  /** 艺人（旧结构 artists / 新结构 ar） */
  artists?: Array<{ name?: string }>
  ar?: Array<{ name?: string }>
  /** 内嵌歌曲对象（部分响应把元数据挂在 song 下） */
  song?: { artists?: Array<{ name?: string }>; duration?: number }
  duration?: number
  dt?: number
}
