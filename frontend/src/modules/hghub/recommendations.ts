/**
 * HGhub 热门插件源推荐（HPP 插件包）。
 *
 * 只收录社区合集 `CoderL98/hghub-plugins` 里的**常规**影视 / 动漫 / 短剧源，
 * 那个仓库里标了 `mature: true` 的条目一律不进推荐位——插件能在本机发起任意
 * 网络请求，推荐位不该把不明用途的分级内容直接塞给用户。
 *
 * 为什么逐个列插件的绝对地址，而不是让用户订阅仓库的 `subs/vod.json`：
 * 那份清单放在 `/subs/` 下，条目里写的却是 `plugins/xxx.js` 这种相对路径，
 * 按列表自身地址解析会变成 `/main/subs/plugins/xxx.js`（404）——上游仓库的已知问题。
 * 推荐位直接给每个插件的绝对地址，导入时逐个下载，绕开这个坑。
 */

/** GitHub 原站（内容的事实源）。 */
const RAW_BASE = 'https://raw.githubusercontent.com/CoderL98/hghub-plugins/main'

/** jsDelivr 镜像：GitHub 直连不通时的备胎，文件与仓库一致。 */
const MIRROR_BASE = 'https://cdn.jsdelivr.net/gh/CoderL98/hghub-plugins@main'

/** 内容类别。只存 key，渲染期再 t()，否则切语言不刷新。 */
export type HghubRecommendationCategory = 'movie' | 'anime' | 'short' | 'korea'

/** 类别 → 中文 key（渲染期 t()）。 */
export const HGHUB_CATEGORY_LABEL: Record<HghubRecommendationCategory, string> =
  {
    movie: '影视',
    anime: '动漫',
    short: '短剧',
    korea: '韩剧',
  }

export interface HghubRecommendedSource {
  /** 插件 id，与插件 meta.id 一致；同时是仓库里的文件名（`<id>.js`）。 */
  id: string
  /** 插件显示名（社区给的专名，不翻译）。 */
  name: string
  /** 一句话说明能力（中文 key，渲染期 t()）。 */
  description: string
  category: HghubRecommendationCategory
}

/** 推荐位的内容顺位按「影视 → 动漫 → 短剧」排，方便一眼扫到想要的类型。 */
export const HGHUB_RECOMMENDED_SOURCES: HghubRecommendedSource[] = [
  {
    id: '4kav',
    name: '4k-av',
    category: 'movie',
    description: '影视综合：分类、搜索与直链播放。',
  },
  {
    id: 'hdmoli',
    name: 'hdmoli',
    category: 'movie',
    description: '电影、剧集与动画，支持搜索。',
  },
  {
    id: 'aowu',
    name: '嗷呜动漫',
    category: 'anime',
    description: '动漫：分类、搜索与多线路解析。',
  },
  {
    id: 'anfuns',
    name: 'anfuns',
    category: 'anime',
    description: '动漫：分类、搜索与多线路播放。',
  },
  {
    id: 'xingya',
    name: '星芽短剧',
    category: 'short',
    description: '短剧：分类、搜索与直链播放。',
  },
  {
    id: 'hjkk',
    name: '韩剧看看',
    category: 'korea',
    description: '韩剧、韩影与韩综。',
  },
]

/**
 * 推荐项的下载地址：`primary` 是 GitHub 原站，`mirror` 是 jsDelivr。
 *
 * 导入失败时按「原站 → 镜像」重试一次就够了：两边文件同源，
 * 都失败说明多半不是链路问题，继续换域名只会拖长等待。
 */
export function recommendedSourceUrl(id: string): {
  primary: string
  mirror: string
} {
  return {
    primary: `${RAW_BASE}/plugins/${id}.js`,
    mirror: `${MIRROR_BASE}/plugins/${id}.js`,
  }
}
