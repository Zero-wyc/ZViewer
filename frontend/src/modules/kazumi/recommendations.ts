/**
 * Kazumi 热门规则推荐。
 *
 * 清单取自 KazumiRules 的官方索引（`index.json`）：那个索引由规则作者维护，
 * 每条都带 version / lastUpdate，「热门」至少有据可查，不是凭印象排的。
 * 这里只挑维护活跃、站点互不重叠的几条，顺序按索引里的最近更新排。
 *
 * 两个约束：
 * 1. 全部用官方 raw 地址——后端拉取时会自动走 GitHub 代理，不需要自己拼镜像；
 * 2. 规则文件里的 name 是站点自报的短名（DM84、MXdm…），不是中文站名，
 *    所以每条补一行域名，免得用户只看到一串字母。
 */

const RULE_BASE = 'https://raw.githubusercontent.com/Predidit/KazumiRules/main'

export interface KazumiRecommendedRule {
  /** 仓库里的规则文件名（对应 `<file>.json`）。 */
  file: string
  /** 规则显示名（与规则文件里的 name 一致）。 */
  name: string
  /** 站点域名，帮助判断是哪家站。 */
  site: string
  /** 后端内置的默认规则（空配置时也会加载）。 */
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

/** 规则文件的绝对地址。 */
export function kazumiRuleUrl(file: string): string {
  return `${RULE_BASE}/${file}.json`
}
