/**
 * ani-subs 内置热门源推荐。
 *
 * 地址取自官方订阅仓库 `creamycake-anime/animeko-subs` 的单源文件
 * （`subs/web/tN/<name>.json`），而不是 sub.creamycake.org 的整份订阅：
 * 后者一次带十几个源、还夹着已知不可用的条目，用户想只加一个源时没得选。
 *
 * 后端已支持把裸的单源 JSON 当「只有一个源的订阅」加载，并给 provider id
 * 加地址后缀——否则多个单源的 index 都是 0，会在注册表里互相覆盖。
 *
 * tier 是上游给的质量档位（t0 最高，t4 兜底），这里只展示、不自行排序名次。
 */

const SOURCE_BASE =
  'https://raw.githubusercontent.com/creamycake-anime/animeko-subs/main/subs'

export interface AniSubsRecommendedSource {
  /** 源名称（与 JSON 里的 arguments.name 一致，也是仓库里的文件名）。 */
  name: string
  /** 上游档位，数字越小越优先；仓库路径就是 `web/t<tier>/<name>.json`。 */
  tier: number
}

export const ANISUBS_RECOMMENDED_SOURCES: AniSubsRecommendedSource[] = [
  { name: '2k动漫', tier: 1 },
  { name: '嘀嗒影视', tier: 1 },
  { name: '七色番', tier: 2 },
  { name: '路漫漫', tier: 2 },
  { name: '樱花动漫', tier: 4 },
  { name: '嘀哩嘀哩', tier: 4 },
]

/** 单源地址。文件名带中文，逐段编码（与后端 url.PathEscape 的结果一致）。 */
export function anisubsSourceUrl(source: AniSubsRecommendedSource): string {
  const path = `web/t${source.tier}/${source.name}.json`
  return `${SOURCE_BASE}/${path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')}`
}
