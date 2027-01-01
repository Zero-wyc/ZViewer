import type { SourceType } from './source-forms'

/** 推送面板的数据源目录：选项、Beta 门控、全网搜片分组映射 */

/** 全网搜片是动作项不是数据源；onChange 单独拦截，不会改变受控的 sourceType */
export const CRAWLER_SEARCH_VALUE = '__crawler-search__'

/** 仅 Beta 模式出现的选项：番剧源三件套、全网搜片与 Twitch 直播 */
export const BETA_ONLY_OPTIONS = new Set<string>([
  'anime',
  'kazumi',
  'anich',
  'cms',
  'hghub',
  // Twitch 直播：国内需域前置直连，稳定性仍在观察，先按 Beta 功能门控
  'twitch',
  CRAWLER_SEARCH_VALUE,
])

/** 全网搜片的子源映射：子源决定走哪个库，sourceType 映射回原有播放链 */
export type CrawlLibrary = 'local' | 'anisubs' | 'kazumi' | 'cms' | 'hghub'

export const CRAWL_GROUP_SOURCES = new Set<string>([
  'crawler',
  'anime',
  'kazumi',
  'cms',
  'hghub',
])

export const CRAWL_LIBRARY_SOURCES: Record<CrawlLibrary, SourceType> = {
  local: 'crawler',
  anisubs: 'anime',
  kazumi: 'kazumi',
  cms: 'cms',
  hghub: 'hghub',
}

export const CRAWL_LIBRARY_OPTIONS: { value: CrawlLibrary; label: string }[] = [
  { value: 'local', label: '本地规则' },
  { value: 'anisubs', label: 'AniSubs 番剧源' },
  { value: 'kazumi', label: 'Kazumi 番剧源' },
  { value: 'cms', label: 'TVBox 采集源' },
  { value: 'hghub', label: 'HGhub 插件源' },
]

/** 由 sourceType 反推子源，不在分组内返回 local */
export function crawlLibraryOf(sourceType: SourceType): CrawlLibrary {
  if (sourceType === 'anime') return 'anisubs'
  if (sourceType === 'kazumi') return 'kazumi'
  if (sourceType === 'cms') return 'cms'
  if (sourceType === 'hghub') return 'hghub'
  return 'local'
}

export const ALL_SOURCE_OPTIONS: {
  value: string
  label: string
  rootOnly?: boolean
}[] = [
  { value: 'bilibili', label: '哔哩哔哩' },
  { value: 'twitch', label: 'Twitch 直播' },
  { value: 'mp4', label: '视频直链' },
  { value: 'webdav', label: 'WebDAV' },
  { value: 'ftp', label: 'FTP' },
  { value: 'openlist', label: 'OpenList' },
  { value: 'emby', label: 'Emby' },
  { value: 'jellyfin', label: 'Jellyfin' },
  { value: 'anime', label: 'ani-subs 番剧源' },
  { value: 'kazumi', label: 'Kazumi 番剧源' },
  { value: 'anich', label: 'AniCh 番剧源' },
  { value: 'cms', label: 'TVBox 采集源' },
  { value: 'hghub', label: 'HGhub 插件源' },
  { value: 'server-files', label: '服务器文件', rootOnly: true },
  { value: CRAWLER_SEARCH_VALUE, label: '全网搜片' },
]
