import type { SourceType } from './source-forms'

/**
 * 推送面板的「数据源目录」：选项、Beta 门控、全网搜片分组映射。
 *
 * 这些是纯数据与纯函数，和组件状态无关，放在单独模块里既可以给其他入口
 * （如快捷添加）复用，也避免改动交互时顺手改坏源清单。
 */

/**
 * 下拉里的「全网搜片」不是数据源，而是一个动作项。
 *
 * Dropdown 的 value 受控于 sourceType，所以这个值永远不会被选中；onChange 里
 * 单独拦截它、打开搜片弹窗后直接 return，select 看起来就停在原来的数据源上。
 */
export const CRAWLER_SEARCH_VALUE = '__crawler-search__'

/**
 * 只在 Beta 模式开启时出现的选项：番剧源三件套 + 全网搜片。
 *
 * 全网搜片依赖爬虫规则与 LLM 生成的站点脚本，属于试验性能力，Beta 关掉后
 * 入口整体消失（管理页的「全网搜片」标签也一并收起）。
 */
export const BETA_ONLY_OPTIONS = new Set<string>([
  'anime',
  'kazumi',
  'cms',
  'hghub',
  CRAWLER_SEARCH_VALUE,
])

/**
 * 「全网搜片」是一个分组入口，子源决定真正走哪个库：
 * 本地规则（弹窗搜索）/ AniSubs / Kazumi / TVBox。
 *
 * 分组内仍然复用各库原有的组件与添加流程，sourceType 只是被映射成
 * anime / kazumi / cms / crawler，所以播放链与历史记录完全不受影响。
 */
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

/** 由当前 sourceType 反推子源（不在分组内时返回 local）。 */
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
  { value: 'mp4', label: '视频直链' },
  { value: 'webdav', label: 'WebDAV' },
  { value: 'ftp', label: 'FTP' },
  { value: 'openlist', label: 'OpenList' },
  { value: 'emby', label: 'Emby' },
  { value: 'jellyfin', label: 'Jellyfin' },
  { value: 'anime', label: 'ani-subs 番剧源' },
  { value: 'kazumi', label: 'Kazumi 番剧源' },
  { value: 'cms', label: 'TVBox 采集源' },
  { value: 'hghub', label: 'HGhub 插件源' },
  { value: 'server-files', label: '服务器文件', rootOnly: true },
  { value: CRAWLER_SEARCH_VALUE, label: '全网搜片' },
]
