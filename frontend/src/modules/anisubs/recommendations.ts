/**
 * ani-subs 热门源 / 订阅推荐。
 *
 * 两类入口：
 * 1. 以前「留空自动加载」的两份内置订阅（css1 / bt1）——现在必须显式点添加；
 * 2. 官方订阅仓库 `creamycake-anime/animeko-subs` 的单源文件
 *    （`subs/web/tN/<name>.json`），让人可以只订一个源。
 *
 * 后端已支持把裸的单源 JSON 当「只有一个源的订阅」加载，并给 provider id
 * 加地址后缀——否则多个单源的 index 都是 0，会在注册表里互相覆盖。
 *
 * tier 是上游给的质量档位（t0 最高，t4 兜底），这里只展示、不自行排序名次。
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
