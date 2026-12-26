/**
 * 同步播放模块类型定义，WatchTogetherState 的唯一权威源
 * roomStore 从此处 re-export，旧导入路径仍可用
 */
import type { QualityOption } from '@/modules/bilibili/types'
import type { MediaFormat } from '@/lib/mediaFormat'

/** 视频源类型（与 roomStore.Movie.sourceType 对齐） */
export type SourceType =
  'url' | 'webdav' | 'ftp' | 'openlist' | 'smb' | 'bilibili' | 'anime' | string

/**
 * 视频格式，与 lib/mediaFormat.ts 的 MediaFormat 对齐
 * 允许 mkv/avi/webm 等容器格式，前端据此判断是否可播放
 */
export type VideoFormat = MediaFormat

/**
 * 房主与观众同步的播放状态：房主经 watch-together-state 广播，观众应用到本地 video
 * 这是前端的唯一权威定义，store、hooks、components 都从这里导入
 */
export interface WatchTogetherState {
  /** 服务端播放记忆的进度锚点，单位为 Unix 毫秒。 */
  updatedAt?: number
  sourceUrl: string
  sourceType: SourceType
  audioUrl?: string
  format?: VideoFormat
  videoCodec?: string
  audioCodec?: string
  cid?: number
  isPlaying: boolean
  currentTime: number
  playbackRate: number
  duration: number
  /** B站当前清晰度 qn */
  currentQn?: number
  /** B站可用清晰度列表 */
  acceptQuality?: QualityOption[]
  /** 源指定的防盗链 headers（Referer/UA 等），由后端 resolve 返回 */
  headers?: Record<string, string>
  /** 是否为预览源（未加入影片列表的临时播放） */
  isPreview?: boolean
  /** 预览源的显示标题 */
  previewTitle?: string
  /**
   * 房主是否启用了 CLI 高画质代理，仅房主广播时设置
   * 观众用不了房主的 CLI，收到 true 时强制走 MP4，避免被迫走服务器 DASH 耗带宽
   */
  hostCliEnabled?: boolean
  /**
   * 缓冲模式，仅 B站 DASH 源有效：先把 m4s 流完整缓存到 IndexedDB，
   * 再用 blob URL 播放，避开 URL 过期与网络波动
   * 房主缓存完成后才广播 isPlaying=true；观众收到后独立缓存，
   * 缓存期间不应用 isPlaying，完成后跳到房主 currentTime
   */
  bufferMode?: boolean
  /**
   * 影片级浏览器播放引擎（playsvideo）开关，随状态广播
   * false 时强制原生直连，且是唯一门控，原生失败也不回退管线
   */
  playsvideoEnabled?: boolean
  /**
   * 挂载直链模式，随状态广播：true 时直连失败不回退服务器代理，直接报错
   */
  noProxyFallback?: boolean
  /**
   * 直播源标记：进度条、时长、倍速都无意义，观众跳过进度校正与 seek 同步，
   * 各端各自贴近直播边缘播放
   */
  isLive?: boolean
  /**
   * 直播线路 CLI：属于播放源属性而非本机偏好，随房主状态广播，
   * 保证全房间看同一条线路
   */
  liveDirect?: boolean
}

/** 房主发出的控制动作 */
export type ControlAction = 'play' | 'pause' | 'seek' | 'rate'

/** 房主发出的控制事件 payload */
export interface ControlPayload {
  action: ControlAction
  value?: number
  serverTs?: number
}

/** `watch-together-state` 事件 payload */
export interface StatePayload {
  state: WatchTogetherState
  /** 房主侧递增序号：观众检出跳号即请求全量状态 */
  seq?: number
  /** 房主显式强制同步（「同步进度」按钮），观众收到后硬校正进度与播放意图 */
  force?: boolean
  /**
   * 发送时刻的 Unix 毫秒时间戳，服务端据此补偿传输延迟（clamp 0~1.5s × rate，仅播放中），
   * 使持久化基线锚定在服务器时间轴上
   */
  clientTs?: number
}

/** `host-heartbeat` 事件 payload：房主定时广播的轻量心跳信息 */
export interface HeartbeatPayload {
  currentTime: number
  isPlaying: boolean
  /**
   * 播放倍速，观众据此计算自适应 seek 阈值
   * 缺省按 1 算，2x 下 5s 心跳间隔就有 10s 进度差，每次心跳都会 seek
   */
  playbackRate: number
  /**
   * 房主事件抑制标记：true 表示房主正在切源或恢复进度，
   * 观众只重置离线计时器，不做进度校正与 isPlaying 同步
   * 抑制期间仍要发心跳，否则长缓冲下载会被误判成房主离线
   */
  suppressed?: boolean
  /**
   * 发送时刻的 Unix 毫秒时间戳，服务端补偿延迟后并入播放记忆基线（仅播放中）
   */
  clientTs?: number
}

/** 统一心跳协议（#14）：房主在线 / 房主离线共用同一事件 */
export interface SyncHeartbeatPayload {
  /** 来源：'host'（房主在线） | 'server'（房主离线，服务器接管） */
  source: 'host' | 'server'
  /** 房主在线时直接携带的字段 */
  currentTime?: number
  isPlaying?: boolean
  playbackRate?: number
  suppressed?: boolean
  /** 房主离线时由服务器推算的完整状态 */
  state?: WatchTogetherState
  /**
   * 服务器心跳附带的房主在线状态，仅 source='server' 时填充
   * 观众据此校正跟随状态，覆盖错过 host-disconnected 的场景
   */
  hostOnline?: boolean
  /**
   * 房间已进入「无主持」（房主超过宽限期未回），进度完全由服务器时钟驱动
   * 与 hostOnline=false 的区别：宽限期内房主可能只是闪断，hostless 才是确定接管
   */
  hostless?: boolean
}

/** `viewer-joined` 事件 payload：观众加入房间通知 */
export interface ViewerJoinedPayload {
  roomId?: string
  viewerSocketId: string
  userId?: number
  /** 游客身份：逐人点片权限对游客按它记账 */
  guestId?: string
  username?: string
  role?: string
}

/** `viewer-left` 事件 payload：观众离开房间通知 */
export interface ViewerLeftPayload {
  roomId?: string
  viewerSocketId: string
}

/** `viewer-renamed` 事件 payload：观众在房间内修改了昵称 */
export interface ViewerRenamedPayload {
  roomId?: string
  viewerSocketId: string
  username: string
}

/** 轨道类型：弹幕或字幕，即 track-change 的 type 字段 */
export type TrackType = 'danmaku' | 'subtitle'

/**
 * track-change 事件 payload：type 为 danmaku 时 value 是轨道 ID（string）或 null，
 * 为 subtitle 时 value 是轨道索引（number）或 null
 * 后端用 socket.to(roomId).emit 转发给房间内其他成员
 */
export interface TrackChangePayload {
  type: TrackType
  value: string | number | null
}

/**
 * 轨道变化订阅回调：弹幕轨道收到 string | null，字幕轨道收到 number | null
 */
export type TrackChangeHandler<TValue> = (value: TValue | null) => void
