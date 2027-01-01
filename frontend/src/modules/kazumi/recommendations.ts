/**
 * Kazumi 热门规则推荐
 *
 * 清单取自 KazumiRules 的 index.json，列出当前全部未标记 deprecated 的活跃规则
 * （上游 92 条里只有 14 条活跃）。一律用官方 raw 地址，后端拉取时自动走 GitHub 代理。
 * builtin 表示该条在后端 defaultRules 里，空配置时也会加载。上游已废弃的 MXdm、xfdmneo 不再列出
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
  { file: 'DM84', name: 'DM84', site: 'dm84.top', builtin: true },
  { file: '7sefun', name: '7sefun', site: '7sefun.top', builtin: true },
  { file: 'AGE', name: 'AGE', site: 'agedm.io', builtin: true },
  { file: 'LMM', name: 'LMM', site: 'lmm21.com', builtin: true },
  { file: 'mutefun', name: 'mutefun', site: 'mutedm.com', builtin: true },
  {
    file: 'giriGiriLove',
    name: 'giriGiriLove',
    site: 'ani.girigirilove.com',
    builtin: true,
  },
  { file: 'Fantuan', name: 'Fantuan', site: 'acgfta.com' },
  { file: 'cyfz', name: 'cyfz', site: 'cyfz.org' },
  { file: 'dalvdm', name: 'dalvdm', site: 'sbdl.cc' },
  { file: 'lzizy', name: 'lzizy', site: 'lzizy.net' },
  { file: 'mifun', name: 'mifun', site: 'ios.mifun.org' },
  { file: 'moonci', name: 'moonci', site: 'moonci.com' },
  { file: 'xzh', name: 'xzh', site: 'xzhacg.com' },
  { file: 'zakoway', name: 'zakoway', site: 'zakoway.com' },
]

/** 规则文件的绝对地址 */
export function kazumiRuleUrl(file: string): string {
  return `${RULE_BASE}/${file}.json`
}
