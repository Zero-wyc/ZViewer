/**
 * ani-subs 热门源/订阅推荐：以前的内置订阅改为显式添加，另列官方仓库单源文件。
 * 后端支持单源 JSON 并按地址后缀区分 provider id，避免多个单源 index 相同互相覆盖。
 * tier 是上游质量档位（t0 最高），这里只展示不排序
 */

const SOURCE_BASE =
  'https://raw.githubusercontent.com/creamycake-anime/animeko-subs/main/subs'

/** 以前的内置默认订阅；现在只作为推荐项出现，留空不再加载。 */
const DEFAULT_SUBSCRIPTIONS = {
  css1: 'https://sub.creamycake.org/v1/css1.json',
  bt1: 'https://sub.creamycake.org/v1/bt1.json',
}

export interface AniSubsRecommendedSource {
  /** 卡片显示名。 */
  name: string
  /** 上游档位，数字越小越优先；仓库路径就是 `web/t<tier>/<name>.json`。 */
  tier?: number
  /** 订阅地址；不填则由 name + tier 拼官方仓库里的单源地址。 */
  url?: string
  /** 原来是留空自动加载的内置订阅。 */
  builtin?: boolean
  /** 卡片副标题（中文 key，渲染期 t()）。 */
  note: string
}

export const ANISUBS_RECOMMENDED_SOURCES: AniSubsRecommendedSource[] = [
  {
    name: '官方在线订阅（css1）',
    url: DEFAULT_SUBSCRIPTIONS.css1,
    builtin: true,
    note: '内置的在线番剧 / API 源订阅，点一下写进配置。',
  },
  {
    name: '官方 BT 订阅（bt1）',
    url: DEFAULT_SUBSCRIPTIONS.bt1,
    builtin: true,
    note: 'BT 资源检索，条目是 torrent / magnet，浏览器无法直接直播。',
  },
  { name: '2k动漫', tier: 1, note: '官方订阅仓库 · 单源' },
  { name: '嘀嗒影视', tier: 1, note: '官方订阅仓库 · 单源' },
  { name: '七色番', tier: 2, note: '官方订阅仓库 · 单源' },
  { name: '路漫漫', tier: 2, note: '官方订阅仓库 · 单源' },
  { name: '樱花动漫', tier: 4, note: '官方订阅仓库 · 单源' },
  { name: '嘀哩嘀哩', tier: 4, note: '官方订阅仓库 · 单源' },
]

/** 推荐项的地址：内置订阅直接给，单源按官方仓库路径拼（中文逐段编码）。 */
export function anisubsSourceUrl(source: AniSubsRecommendedSource): string {
  if (source.url) return source.url
  const path = `web/t${source.tier}/${source.name}.json`
  return `${SOURCE_BASE}/${path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')}`
}
