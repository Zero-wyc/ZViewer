/** AniCh 类型定义，与后端 backend-go/internal/anich/types.go 对应 */

/** 媒体容器格式 */
export type AnichMediaFormat = 'mp4' | 'hls' | 'flv' | 'unknown'

/** 数据源信息 */
export interface AnichSource {
  id: string
  name: string
}

/** 搜索结果 */
export interface AnichSearchResult {
  id: string
  title: string
  cover?: string
  description?: string
  source: string
}

/** 分集携带的外部站点映射 */
export interface AnichSite {
  site: string
  id: string
}

/** 播放参数，后端 resolve 时据此请求 /vod/{bangumiId}/{episode} */
export interface AnichPlaybackParams {
  bangumiId: number
  episode: number
  title?: string
  duration?: number
  sites?: AnichSite[]
  opStart?: number
  opEnd?: number
  edStart?: number
  edEnd?: number
  [key: string]: unknown
}

/** 剧集信息（字段与 AniSubsEpisode 同构，供 AnimeSourceBrowser 复用） */
export interface AnichEpisode {
  id: string
  title: string
  episodeNumber: number
  playbackParams: Record<string, unknown>
}

/** 解析后的播放地址 */
export interface AnichResolvedSource {
  url: string
  headers?: Record<string, string>
  format?: AnichMediaFormat
}

/** 可选播放线路（后端 /lines 返回，按推荐顺序排序去重） */
export interface AnichLine {
  /** 线路稳定 ID（URL 哈希），解析时经 lineId 回传 */
  id: string
  /** 排序后的序号，从 1 开始 */
  index: number
  /** 简短标签，如「1080P · jk-11 · MP4」 */
  label: string
  caption?: string
  from?: string
  title?: string
  /** 清晰度档：3=1080P/蓝光，2=720P，1=其余 */
  quality: number
  format?: string
  advance?: boolean
}
