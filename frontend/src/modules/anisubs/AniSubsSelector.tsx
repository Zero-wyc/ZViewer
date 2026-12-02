/**
 * ani-subs 选择器：复用 AnimeSourceBrowser（站点 → 搜索 → 选集）。
 * 首项是聚合搜索，后端并发抓取并去重，结果自带真实 source key，选集路由直接用它。
 * 默认聚合，单站点选项保留给慢源或指定线路
 */

import {
  AnimeSourceBrowser,
  type AnimeSourceBrowserProps,
} from '@/modules/anime-browser'
import type { AniSubsSearchResult, AniSubsSource } from './types'
import {
  getAniSubsEpisodes,
  getAniSubsSources,
  searchAllAniSubs,
  searchAniSubs,
} from './api'
import { t } from '@/i18n'

/** 聚合搜索虚拟站点 id（站点下拉首项） */
const AGGREGATE_SOURCE_ID = '__all__'

export function AniSubsSelector(props: AnimeSourceBrowserProps) {
  return (
    <AnimeSourceBrowser
      {...props}
      kind="anisubs"
      title={t('ani-subs 番剧源')}
      getSources={getSourcesWithAggregate}
      search={searchAniSubsCompat}
      getEpisodes={getAniSubsEpisodes}
    />
  )
}

/** 下拉数据源：首项聚合搜索；模块级函数保证引用稳定 */
async function getSourcesWithAggregate(): Promise<AniSubsSource[]> {
  const sources = await getAniSubsSources()
  return [
    { id: AGGREGATE_SOURCE_ID, name: t('全部站点（聚合搜索）') },
    ...sources,
  ]
}

async function searchAniSubsCompat(
  source: string,
  keyword: string
): Promise<AniSubsSearchResult[]> {
  if (source === AGGREGATE_SOURCE_ID) return searchAllAniSubs(keyword)
  return searchAniSubs(source, keyword)
}
