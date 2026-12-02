/**
 * HGhub 热门插件源推荐（HPP 插件包）
 * 只收录社区合集 CoderL98/hghub-plugins 的常规影视 / 动漫 / 短剧源，mature 条目不进推荐位
 * 逐个给插件绝对地址：上游 subs/vod.json 的相对路径按列表地址解析会 404
 */

/** GitHub 原站 */
const RAW_BASE = 'https://raw.githubusercontent.com/CoderL98/hghub-plugins/main'

/** jsDelivr 镜像，GitHub 直连不通时使用 */
const MIRROR_BASE = 'https://cdn.jsdelivr.net/gh/CoderL98/hghub-plugins@main'

/** 内容类别；只存 key，渲染期再 t()，否则切语言不刷新 */
export type HghubRecommendationCategory = 'movie' | 'anime' | 'short' | 'korea'

/** 类别 → 中文 key */
export const HGHUB_CATEGORY_LABEL: Record<HghubRecommendationCategory, string> =
  {
    movie: '影视',
    anime: '动漫',
    short: '短剧',
    korea: '韩剧',
  }

export interface HghubRecommendedSource {
  /** 插件 id，与插件 meta.id 一致，同时是仓库里的文件名 <id>.js */
  id: string
  /** 插件显示名，社区专名，不翻译 */
  name: string
  /** 一句话说明能力 */
  description: string
  category: HghubRecommendationCategory
}

/** 推荐位按影视、动漫、短剧、韩剧排序 */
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
 * 推荐项的下载地址：primary 是 GitHub 原站，mirror 是 jsDelivr
 * 导入失败时按原站 → 镜像重试一次即可，两端同源，都失败多为非链路问题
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
