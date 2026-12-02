/** ani-subs 类型定义：与后端 services/anisubs/types.ts 对应，独立于 resolveSource.ts */

/** 媒体容器格式 */
export type AniSubsMediaFormat = 'mp4' | 'hls' | 'flv' | 'unknown'

/** 数据源信息 */
export interface AniSubsSource {
  id: string
  name: string
}

/** 搜索结果 */
export interface AniSubsSearchResult {
  id: string
  title: string
  cover?: string
  description?: string
  source: string
  /** 站点名：仅聚合搜索有，单站点时下拉已标明 */
  sourceName?: string
  /** 同样命中这个标题的其他站点名（聚合搜索去重后剩下的那些） */
  altSources?: string[]
}

/** 剧集信息 */
export interface AniSubsEpisode {
  id: string
  title: string
  episodeNumber: number
  playbackParams: Record<string, unknown>
}

/** 解析后的播放地址 */
export interface AniSubsResolvedSource {
  url: string
  headers?: Record<string, string>
  format?: AniSubsMediaFormat
}
