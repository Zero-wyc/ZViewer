/**
 * 全网搜片页用到的接口与视图状态类型。
 *
 * 只保留页面需要渲染的字段（后端 PublicView 的子集），与后端协议解耦：
 * 后端加字段不会影响这里，页面要新字段时再显式补。
 */

export type ViewMode = 'list' | 'card'

/** 一条可用性检测结果；停用的规则 ok=true 但带 error=已停用，界面按中性显示。 */
export interface AvailabilityItem {
  id: string
  library?: string
  name: string
  ok: boolean
  error?: string
}

export interface CrawlerRuleRow {
  id: string
  name: string
  site: string
  enabled: boolean
  visibility: string
  version: number
  updatedAt: string
  stats?: { searches?: number; last_error?: string }
}

export interface CrawlerRuntimeStatus {
  root: string
  rules: number
  accounts: number
  scriptRules: number
  llmConfigured: boolean
  browser: { available: boolean; running: boolean; error?: string }
}

export interface ImportReportItem {
  name: string
  action: 'create' | 'update' | 'failed'
  ruleId?: string | null
  error?: string
  notes?: string[]
  warnings?: string[]
}

export interface ImportReport {
  success: boolean
  mode: string
  dryRun: boolean
  total: number
  imported: number
  updated: number
  failed: number
  warnings?: string[]
  backupFile?: string
  items?: ImportReportItem[]
}
