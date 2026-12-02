/**
 * Kazumi 热门规则推荐
 *
 * 清单取自 KazumiRules 的 index.json，只挑维护活跃、站点互不重叠的几条，按最近更新排。
 * 一律用官方 raw 地址，后端拉取时自动走 GitHub 代理；规则文件里的 name 是站点自报
 * 短名，所以每条另补一行域名。
 */

const RULE_BASE = 'https://raw.githubusercontent.com/Predidit/KazumiRules/main'

export interface KazumiRecommendedRule {
  /** 仓库里的规则文件名，对应 `<file>.json` */
  file: string
  /** 规则显示名，与规则文件里的 name 一致 */
  name: string
  /** 站点域名 */
  site: string
  /** 后端内置的默认规则，空配置时也会加载 */
  builtin?: boolean
}

export const KAZUMI_RECOMMENDED_RULES: KazumiRecommendedRule[] = [
  { file: 'AGE', name: 'AGE', site: 'agedm.io' },
  { file: 'LMM', name: 'LMM', site: 'lmm22.com' },
  { file: 'mutefun', name: 'mutefun', site: 'mutedm.com' },
  { file: 'giriGiriLove', name: 'giriGiriLove', site: 'ani.girigirilove.com' },
  { file: 'DM84', name: 'DM84', site: 'dmbus.cc', builtin: true },
  { file: 'MXdm', name: 'MXdm', site: 'dcc3.com', builtin: true },
]

/** 规则文件的绝对地址 */
export function kazumiRuleUrl(file: string): string {
  return `${RULE_BASE}/${file}.json`
}
