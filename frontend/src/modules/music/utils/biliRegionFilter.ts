/**
 * B站 列表过滤装饰：屏蔽词匹配、分区条目装饰（require 限定 + 分区/全局屏蔽词）
 * 被 node:test 直接以 TS 运行（类型剥离），只允许 type-only 外部依赖，不得引入运行时 import
 */
import type { BilibiliVideoItem } from '@/modules/bilibili/bilibiliApi'

/** 屏蔽词作用范围：标题、标签或两者，每词可单独设置 */
export type BlockWordScope = 'title' | 'tag' | 'both'

export interface BlockWord {
  word: string
  scope: BlockWordScope
}

/** 标签词来源：search 关键词 / btag B站 tag / both 两源，点击徽标循环切换 */
export type RegionTagSource = 'search' | 'btag' | 'both'

/** 标签词属性：aggregate 并入列表 / require 视频标签须含该词，点击徽标切换 */
export type RegionTagRole = 'aggregate' | 'require'

export interface RegionTagRule {
  word: string
  /** 来源方式，仅 aggregate 生效；require 按视频 tag 匹配 */
  source: RegionTagSource
  role: RegionTagRole
}

export interface RegionTagEntry {
  name: string
  /** 标签词规则，首个默认为分类名的 search 词 */
  tags?: RegionTagRule[]
  /** 分区限定屏蔽词，仅该分区列表生效，作用范围语义同全局屏蔽词 */
  blockWords?: BlockWord[]
}

/** 分区规则列表，未自定义时以分类名为单个 search 聚合词 */
export function getRegionRules(tag: RegionTagEntry): RegionTagRule[] {
  return (
    tag.tags ?? [
      {
        word: tag.name,
        source: 'search' as RegionTagSource,
        role: 'aggregate' as RegionTagRole,
      },
    ]
  )
}

/** 按各自作用范围匹配标题/标签（不区分大小写），命中即剔除；全局与分区屏蔽词共用此逻辑 */
export function filterByBlockWords(
  list: BilibiliVideoItem[],
  words: BlockWord[]
): BilibiliVideoItem[] {
  if (words.length === 0) return list
  return list.filter((it) => {
    const title = it.title.toLowerCase()
    const tag = (it.tag ?? '').toLowerCase()
    return !words.some(({ word, scope }) => {
      const w = word.toLowerCase()
      if (scope === 'title') return title.includes(w)
      if (scope === 'tag') return tag.includes(w)
      return title.includes(w) || tag.includes(w)
    })
  })
}

/** 缓存条目转展示条目：require 限定 + 分区屏蔽词 + 全局屏蔽词，封面代理由调用方追加 */
export function decorateRegionItems(
  merged: BilibiliVideoItem[],
  tag: RegionTagEntry,
  blockWords: BlockWord[]
): BilibiliVideoItem[] {
  const requireWords = getRegionRules(tag)
    .filter((r) => r.role === 'require')
    .map((r) => r.word.toLowerCase())
  let filtered = merged
  if (requireWords.length > 0) {
    filtered = filtered.filter((it) => {
      const tags = (it.tag ?? '').toLowerCase()
      return requireWords.every((w) => tags.includes(w))
    })
  }
  filtered = filterByBlockWords(filtered, tag.blockWords ?? [])
  return filterByBlockWords(filtered, blockWords)
}
