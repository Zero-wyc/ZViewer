/** B站 相关类型；QualityOption 与 ResolvedSource 也被其他源使用，由 resolveSource.ts re-export */
import type { MediaFormat } from '@/lib/mediaFormat'

export interface QualityOption {
  id: number
  label: string
  resolution?: string
}

/** 分 P 信息：每集有独立 cid，切集按 cid 重新解析 */
export interface BilibiliVideoPage {
  /** 分集序号，从 1 开始 */
  page: number
  /** 分集 cid */
  cid: number
  /** 分集标题（part） */
  part: string
  /** 分集时长（秒） */
  duration: number
  /** PGC：番剧分集 ep_id（切集时必须按 ep 链接重解析） */
  epId?: number
  /** PGC：B站 badge（'会员'/'限免'/''），用于标注会员专享集 */
  badge?: string
  /** Emby/Jellyfin 剧集 path（切集按此重新解析）；其他源无此字段 */
  path?: string
  /** Emby/Jellyfin 剧集卡：分集所属挂载 ID（切集解析用） */
  mountId?: number
}

export interface ResolvedSource {
  title?: string
  videoUrl: string
  audioUrl?: string
  /** 候选 CDN 地址：仅本地 CLI 代理播放时用于换节点，客户端只认一个代理 URL */
  videoBackupUrls?: string[]
  audioBackupUrls?: string[]
  videoCodec?: string
  audioCodec?: string
  duration?: number
  /** 媒体容器格式。FTP/WebDAV/OpenList 可能返回 mkv/avi 等浏览器不支持的格式。 */
  format: MediaFormat
  loggedIn?: boolean
  cid?: number
  currentQn?: number
  acceptQuality?: QualityOption[]
  /** 当前视频轨是否 HDR（B站 HDR 真彩 / 杜比视界）。 */
  isHdr?: boolean
  /** HDR 类型：hlg=HDR 真彩；dolby-vision=杜比视界（浏览器基本无法解码）。 */
  hdrType?: 'hlg' | 'dolby-vision'
  /** 当前视频轨编码 id：7=AVC / 12=HEVC / 13=AV1，供解码能力探测。 */
  videoCodecid?: number
  /** 大会员状态：0=非大会员，1=大会员。用于统一会员感知逻辑。 */
  vipStatus?: number
  /** 多 P 视频的分集列表（单 P 视频为 undefined） */
  pages?: BilibiliVideoPage[]
  /** 当前播放的分集序号（从 1 开始，默认 1） */
  currentPage?: number
  /** 展开短链后的完整地址；下游 BV 提取、分 P 解析、弹幕匹配不再依赖短链 */
  resolvedUrl?: string
  /** PGC：当前播放集 ep_id */
  epId?: number
  /** PGC：整季 season_id */
  seasonId?: number
  /** PGC：整季标题（番剧/影视名，已拼进 title） */
  seasonTitle?: string
  /** PGC：当前集为试看/预览流（会员专享集 + 非大会员账号） */
  preview?: boolean
  /** 直播源标记：videoUrl 为长连接地址、duration=0，播放器按直播模式挂载 */
  isLive?: boolean
  /** 直播：房间号（非直播源为空） */
  roomId?: number
  /** 直播：主播昵称 */
  uname?: string
  /** 直播：封面 */
  cover?: string
  /** 直播：开播状态 0=未开播 1=直播中 2=轮播 */
  liveStatus?: number
  /** 直播：取流地址签名过期时间（Unix 秒，0 表示未知） */
  expiresAt?: number
}

/** B站 直播解析结果（后端 /api/stream/resolve-bilibili-live） */
export interface ResolvedLiveSource {
  roomId: number
  shortId?: number
  uid?: number
  title: string
  uname?: string
  cover?: string
  keyframe?: string
  area?: string
  liveStatus: number
  liveTime?: string
  online?: number
  /** flv | hls */
  format: MediaFormat
  protocol?: string
  codec?: string
  videoUrl: string
  currentQn?: number
  qualities?: QualityOption[]
  expiresAt?: number
  resolvedUrl?: string
  message?: string
}

export interface BilibiliQrData {
  qrcodeKey: string
  qrUrl: string
  qrDataUrl: string
}

export interface BilibiliUserInfo {
  name: string
  avatar: string
  vipStatus?: 0 | 1
}

/** B站 解析进度行（NDJSON 单行） */
export interface ResolveProgressLine {
  success?: boolean
  status: 'parsing' | 'done' | 'error'
  step?: string
  message?: string
  code?: string
  title?: string
  videoUrl?: string
  audioUrl?: string
  /** 视频 / 音频轨的候选 CDN 地址，供 CLI 代理失败换节点。 */
  videoBackupUrls?: string[]
  audioBackupUrls?: string[]
  videoCodec?: string
  audioCodec?: string
  duration?: number
  format?: MediaFormat
  loggedIn?: boolean
  cid?: number
  currentQn?: number
  acceptQuality?: QualityOption[]
  /** 当前视频轨是否 HDR（B站 HDR 真彩 / 杜比视界）。 */
  isHdr?: boolean
  /** HDR 类型：hlg=HDR 真彩；dolby-vision=杜比视界（浏览器基本无法解码）。 */
  hdrType?: 'hlg' | 'dolby-vision'
  /** 当前视频轨编码 id：7=AVC / 12=HEVC / 13=AV1，供解码能力探测。 */
  videoCodecid?: number
  /** 大会员状态：0=非大会员，1=大会员。后端在解析时会回传该字段。 */
  vipStatus?: number
  /** 多 P 视频的分集列表（单 P 视频为 undefined） */
  pages?: BilibiliVideoPage[]
  /** 当前播放的分集序号（从 1 开始） */
  currentPage?: number
  /** 展开短链后的完整视频地址（后端解析时对 b23.tv 等短链 302 展开） */
  resolvedUrl?: string
  /** PGC：当前播放集 ep_id */
  epId?: number
  /** PGC：整季 season_id */
  seasonId?: number
  /** PGC：整季标题（番剧/影视名） */
  seasonTitle?: string
  /** PGC：当前集为试看/预览流 */
  preview?: boolean
}

export interface BilibiliParseOptions {
  /** 播放模式：true=MP4 直链（最高 720P、seek 顺滑）；false/undefined=DASH（高清、seek 需缓冲） */
  preferMp4?: boolean
  /** 缓冲模式：先把 DASH m4s 下到 IndexedDB 再用 blob 播放；仅 DASH 生效，观众独立缓存 */
  bufferMode?: boolean
  /** CLI 本地高画质代理：用用户 Cookie 解析并代理视频流；未检测到 CLI 时回退服务端 */
  cliEnabled?: boolean
  /** 启用 CLI 前的播放模式，关闭 CLI 后恢复 */
  cliPrevPreferMp4?: boolean
}
