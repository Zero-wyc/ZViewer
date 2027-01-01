import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Download,
  FileJson,
  Globe2,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { SectionHeader } from '@/components/ui/SectionHeader'
import { Spinner } from '@/components/ui/Spinner'
import { Switch } from '@/components/ui/Switch'
import { Tag } from '@/components/ui/Tag'
import { Text, Title } from '@/components/ui/Typography'
import { Modal } from '@/components/ui/Modal'
import { message } from '@/components/ui/message'
import { cn } from '@/lib/utils'
import { apiFetch } from '@/lib/api'
import { t } from '@/i18n'
import {
  CrawlerLibrariesCard,
  type CrawlerLibrary,
} from './CrawlerLibrariesCard'

import {
  AvailabilityTag,
  ImportReportView,
  RuleCard,
  SourceCard,
  ViewModeToggle,
  availabilityKey,
  isFailedAvailability,
} from './crawler'
import type {
  AvailabilityItem,
  CrawlerRuleRow,
  CrawlerRuntimeStatus,
  ImportReport,
  ViewMode,
} from './crawler/types'
/** 全网搜片 Tab：部署时手动导入 GUI 生成的规则包 */
export function CrawlerTab() {
  const [status, setStatus] = useState<CrawlerRuntimeStatus | null>(null)
  const [rules, setRules] = useState<CrawlerRuleRow[]>([])
  const [libraries, setLibraries] = useState<CrawlerLibrary[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  // 忙碌键为 kind:source
  const [importingSource, setImportingSource] = useState('')
  // 导入后靠它刷新来源库卡片
  const [libraryToken, setLibraryToken] = useState(0)

  const [text, setText] = useState('')
  const [fileName, setFileName] = useState('')
  const [mode, setMode] = useState<'merge' | 'replace'>('merge')
  const [clearAccounts, setClearAccounts] = useState(false)
  const [clearRooms, setClearRooms] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [report, setReport] = useState<ImportReport | null>(null)
  const [replaceConfirm, setReplaceConfirm] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<CrawlerRuleRow | null>(null)
  // 选中集合按 id 存，刷新时剔除已消失的 id
  const [selectedRuleIds, setSelectedRuleIds] = useState<Set<string>>(
    () => new Set()
  )
  const [batchDeleteConfirm, setBatchDeleteConfirm] = useState(false)
  const [batchDeleting, setBatchDeleting] = useState(false)
  // 两份列表各自记视图偏好
  const [rulesView, setRulesView] = useState<ViewMode>('card')
  const [sourcesView, setSourcesView] = useState<ViewMode>('card')
  // 键为 rule:<id> 或 source:<library>:<id>，两份列表共用
  const [availability, setAvailability] = useState<
    Record<string, AvailabilityItem>
  >({})
  const [checking, setChecking] = useState('')
  const [removeConfirm, setRemoveConfirm] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restoringId, setRestoringId] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const fetchRules = useCallback(async () => {
    const res = await apiFetch('/api/crawler/rules')
    const data = (await res.json()) as {
      success?: boolean
      rules?: CrawlerRuleRow[]
      message?: string
    }
    if (data.success && data.rules) {
      setRules(data.rules)
      const alive = new Set(data.rules.map((item) => item.id))
      setSelectedRuleIds((prev) => {
        if (prev.size === 0) return prev
        const next = new Set([...prev].filter((id) => alive.has(id)))
        return next.size === prev.size ? prev : next
      })
    }
  }, [])

  const fetchLibraries = useCallback(async () => {
    try {
      const res = await apiFetch('/api/crawler/libraries')
      const data = (await res.json()) as {
        success?: boolean
        libraries?: CrawlerLibrary[]
      }
      if (data.success && data.libraries) setLibraries(data.libraries)
    } catch {
      // 来源库读取失败不影响规则列表
    }
  }, [])

  /** 把来源库的一条源编译成本地规则 */
  const handleImportSource = useCallback(
    async (libraryId: string, source: string) => {
      setImportingSource(`${libraryId}:${source}`)
      try {
        const res = await apiFetch('/api/crawler/libraries/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: libraryId, source, dryRun: false }),
        })
        const data = (await res.json()) as {
          success?: boolean
          saved?: number
          items?: { skipped?: string }[]
          message?: string
        }
        if (!res.ok || !data.success) {
          message.error(
            data.message ?? data.items?.[0]?.skipped ?? t('导入失败')
          )
          return
        }
        message.success(
          t('已导入 {{count}} 条规则', { count: data.saved ?? 0 })
        )
        await fetchRules()
        await fetchLibraries()
        setLibraryToken((value) => value + 1)
      } catch {
        message.error(t('导入失败'))
      } finally {
        setImportingSource('')
      }
    },
    [fetchLibraries, fetchRules]
  )

  const loadAll = useCallback(async () => {
    // 列表刷新后旧检测结果失效，先清空
    setAvailability({})
    setLoading(true)
    try {
      const [statusRes] = await Promise.all([
        apiFetch('/api/crawler/status'),
        fetchRules(),
        fetchLibraries(),
      ])
      const data = (await statusRes.json()) as {
        success?: boolean
        message?: string
      } & Partial<CrawlerRuntimeStatus>
      if (data.success) {
        setStatus({
          root: data.root ?? '',
          rules: data.rules ?? 0,
          accounts: data.accounts ?? 0,
          scriptRules: data.scriptRules ?? 0,
          llmConfigured: data.llmConfigured ?? false,
          browser: data.browser ?? { available: false, running: false },
        })
        setLoadError('')
      } else {
        setLoadError(data.message ?? t('读取规则引擎状态失败'))
      }
    } catch {
      setLoadError(t('读取规则引擎状态失败'))
    } finally {
      setLoading(false)
    }
  }, [fetchLibraries, fetchRules])

  useEffect(() => {
    // 首帧同步置 loading，避免闪空列表
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- 首屏加载 */
    void loadAll()
  }, [loadAll])

  const handlePickFile = async (file: File | undefined) => {
    if (!file) return
    if (file.size > 8 * 1024 * 1024) {
      message.error(t('规则文件不能超过 8 MB'))
      return
    }
    const content = await file.text()
    setText(content)
    setFileName(file.name)
    setReport(null)
  }

  const runImport = async (dryRun: boolean) => {
    const raw = text.trim()
    if (!raw) {
      message.error(t('请先选择 JSON 文件或粘贴规则内容'))
      return
    }
    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      message.error(t('规则内容不是有效 JSON'))
      return
    }
    if (dryRun) {
      setPreviewing(true)
    } else {
      setImporting(true)
    }
    try {
      const res = await apiFetch('/api/crawler/rules/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle: payload,
          mode,
          dryRun,
          clearAccounts,
          clearRooms,
        }),
      })
      const data = (await res.json()) as ImportReport & { message?: string }
      if (!res.ok || data.success === undefined) {
        message.error(data.message ?? t('导入失败'))
        return
      }
      setReport(data)
      if (!dryRun) {
        if (data.failed > 0) {
          message.error(t('部分规则未能导入，请看下方报告'))
        } else {
          message.success(t('导入完成'))
        }
        await loadAll()
      }
    } catch {
      message.error(t('导入失败'))
    } finally {
      setPreviewing(false)
      setImporting(false)
    }
  }

  const handleImportClick = () => {
    if (!text.trim()) {
      message.error(t('请先选择 JSON 文件或粘贴规则内容'))
      return
    }
    if (mode === 'replace') {
      setReplaceConfirm(true)
      return
    }
    void runImport(false)
  }

  const handleToggleRule = async (rule: CrawlerRuleRow, enabled: boolean) => {
    // 先本地乐观更新，失败再回滚
    setRules((prev) =>
      prev.map((item) => (item.id === rule.id ? { ...item, enabled } : item))
    )
    const res = await apiFetch(
      `/api/crawler/rules/${encodeURIComponent(rule.id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ patch: { enabled } }),
      }
    )
    if (!res.ok) {
      setRules((prev) =>
        prev.map((item) =>
          item.id === rule.id ? { ...item, enabled: rule.enabled } : item
        )
      )
      message.error(t('更新规则失败'))
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    const res = await apiFetch(
      `/api/crawler/rules/${encodeURIComponent(deleteTarget.id)}`,
      { method: 'DELETE' }
    )
    setDeleteTarget(null)
    if (res.ok) {
      message.success(t('已删除规则'))
      setRules((prev) => prev.filter((item) => item.id !== deleteTarget.id))
      return
    }
    message.error(t('删除规则失败'))
  }

  const handleBatchDelete = async () => {
    if (selectedRuleIds.size === 0) return
    setBatchDeleting(true)
    try {
      const res = await apiFetch('/api/crawler/rules/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...selectedRuleIds] }),
      })
      const data = (await res.json()) as {
        success?: boolean
        deleted?: number
        failed?: Record<string, string>
        message?: string
      }
      if (!res.ok || !data.success) {
        message.error(data.message ?? t('批量删除失败'))
        return
      }
      const deleted = data.deleted ?? 0
      const failed = Object.keys(data.failed ?? {}).length
      if (deleted > 0) {
        message.success(t('已删除 {{count}} 条规则', { count: deleted }))
      }
      if (failed > 0) {
        message.error(t('{{count}} 条规则删除失败', { count: failed }))
      }
      setSelectedRuleIds(new Set())
      setBatchDeleteConfirm(false)
      await loadAll()
    } catch {
      message.error(t('批量删除失败'))
    } finally {
      setBatchDeleting(false)
    }
  }

  /** hghub 插件来源也参与可用性检测 */
  const librarySourceRows = useMemo(
    () =>
      libraries
        .filter((library) => library.id !== 'local')
        .flatMap((library) =>
          (library.sources ?? []).map((source) => ({ library, source }))
        ),
    [libraries]
  )

  const failedRules = useMemo(
    () =>
      rules.filter((rule) =>
        isFailedAvailability(availability[`rule:${rule.id}`])
      ),
    [availability, rules]
  )
  const failedSources = useMemo(
    () =>
      librarySourceRows.filter(({ library, source }) =>
        isFailedAvailability(availability[`source:${library.id}:${source.id}`])
      ),
    [availability, librarySourceRows]
  )

  /** 真实搜索检测，结果写入对应的 rule/source 列表 */
  const runAvailabilityCheck = useCallback(
    async (kind: 'rules' | 'sources') => {
      setChecking(kind)
      try {
        const res = await apiFetch('/api/crawler/availability', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind }),
        })
        const data = (await res.json()) as {
          success?: boolean
          items?: AvailabilityItem[]
          message?: string
        }
        if (!res.ok || !data.success) {
          message.error(data.message ?? t('检测失败'))
          return
        }
        const items = data.items ?? []
        setAvailability((prev) => {
          const next = { ...prev }
          for (const item of items) next[availabilityKey(item)] = item
          return next
        })
        const failed = items.filter(isFailedAvailability).length
        if (failed === 0) {
          message.success(t('检测完成，全部可用'))
        } else {
          message.warning(t('检测完成：{{count}} 个不可用', { count: failed }))
        }
      } catch {
        message.error(t('检测失败'))
      } finally {
        setChecking('')
      }
    },
    []
  )

  /** 规则直接删，内置库源记入移除名单；移除前复核一次，只删两次都失败的条目 */
  const runAutoRemove = useCallback(async () => {
    if (failedRules.length === 0 && failedSources.length === 0) return
    setRemoving(true)
    try {
      // 探测有网络抖动，单次失败可能误伤刚超时的好源；复核仍失败才移除
      let rulesToRemove = failedRules
      if (failedRules.length > 0) {
        const res = await apiFetch('/api/crawler/availability', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'rules',
            ids: failedRules.map((rule) => rule.id),
          }),
        })
        const data = (await res.json()) as {
          success?: boolean
          items?: AvailabilityItem[]
          message?: string
        }
        if (!res.ok || !data.success) {
          message.error(data.message ?? t('检测失败'))
          return
        }
        const items = data.items ?? []
        setAvailability((prev) => {
          const next = { ...prev }
          for (const item of items) next[availabilityKey(item)] = item
          return next
        })
        const stillFailed = new Set(
          items.filter(isFailedAvailability).map((item) => item.id)
        )
        rulesToRemove = failedRules.filter((rule) => stillFailed.has(rule.id))
      }

      let sourcesToRemove: typeof failedSources = []
      for (const library of libraries) {
        const failed = failedSources.filter(
          ({ library: row }) => row.id === library.id
        )
        if (failed.length === 0) continue
        const res = await apiFetch('/api/crawler/availability', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'sources',
            library: library.id,
            ids: failed.map(({ source }) => source.id),
          }),
        })
        const data = (await res.json()) as {
          success?: boolean
          items?: AvailabilityItem[]
          message?: string
        }
        if (!res.ok || !data.success) {
          message.error(data.message ?? t('检测失败'))
          return
        }
        const items = data.items ?? []
        setAvailability((prev) => {
          const next = { ...prev }
          for (const item of items) next[availabilityKey(item)] = item
          return next
        })
        const stillFailed = new Set(
          items.filter(isFailedAvailability).map((item) => item.id)
        )
        sourcesToRemove = sourcesToRemove.concat(
          failed.filter(({ source }) => stillFailed.has(source.id))
        )
      }

      const removeCount = rulesToRemove.length + sourcesToRemove.length
      if (removeCount === 0) {
        message.success(t('检测完成，全部可用'))
        setRemoveConfirm(false)
        await loadAll()
        return
      }

      if (rulesToRemove.length > 0) {
        const res = await apiFetch('/api/crawler/rules/batch-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: rulesToRemove.map((rule) => rule.id) }),
        })
        const data = (await res.json()) as {
          success?: boolean
          message?: string
        }
        if (!res.ok || !data.success) {
          message.error(data.message ?? t('批量删除失败'))
          return
        }
      }
      for (const library of libraries) {
        const failed = sourcesToRemove.filter(
          ({ library: row }) => row.id === library.id
        )
        if (failed.length === 0) continue
        const configRes = await apiFetch(
          `/api/crawler/libraries/${encodeURIComponent(library.id)}/config`
        )
        const config = (await configRes.json()) as {
          urls?: string[]
          disabledSources?: string[]
        }
        if (!configRes.ok) {
          message.error(t('读取来源库配置失败'))
          return
        }
        const disabled = new Set(config.disabledSources ?? [])
        for (const { source } of failed) {
          disabled.add(source.id)
          disabled.add(source.name)
        }
        const putRes = await apiFetch(
          `/api/crawler/libraries/${encodeURIComponent(library.id)}/config`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              urls: config.urls ?? library.urls ?? [],
              disabledSources: [...disabled],
            }),
          }
        )
        if (!putRes.ok) {
          message.error(t('保存来源库配置失败'))
          return
        }
      }
      message.success(
        t('已移除 {{count}} 个不可用项', {
          count: removeCount,
        })
      )
      setRemoveConfirm(false)
      setAvailability({})
      await loadAll()
    } catch {
      message.error(t('移除失败'))
    } finally {
      setRemoving(false)
    }
  }, [failedRules, failedSources, libraries, loadAll])

  /** 恢复某个库里被移除的源（不传 source 则整库恢复）。 */
  const restoreDisabledSources = useCallback(
    async (library: (typeof libraries)[number], source?: string) => {
      setRestoringId(library.id)
      try {
        const disabled = library.disabledSources ?? []
        let remaining: string[]
        if (!source) {
          remaining = []
        } else {
          // 自动移除会同时写入 id 与 name，后端按其中任一条过滤
          // 恢复时须成对移除，否则源仍会被过滤掉
          const matched = (library.sources ?? []).find(
            (candidate) => candidate.id === source || candidate.name === source
          )
          const paired = new Set<string>([source])
          if (matched) {
            paired.add(String(matched.id))
            paired.add(String(matched.name))
          }
          remaining = disabled.filter((item) => !paired.has(item))
        }
        const res = await apiFetch(
          `/api/crawler/libraries/${encodeURIComponent(library.id)}/config`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              urls: library.urls ?? [],
              disabledSources: remaining,
            }),
          }
        )
        if (!res.ok) {
          message.error(t('保存来源库配置失败'))
          return
        }
        message.success(t('已恢复'))
        await fetchLibraries()
      } catch {
        message.error(t('保存来源库配置失败'))
      } finally {
        setRestoringId('')
      }
    },
    [fetchLibraries]
  )

  const handleExport = async () => {
    const res = await apiFetch('/api/crawler/rules/export')
    if (!res.ok) {
      message.error(t('导出失败'))
      return
    }
    const payload = await res.json()
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'crawler-rules.json'
    link.click()
    URL.revokeObjectURL(url)
  }

  if (loading) {
    return (
      <div className="py-12">
        <Spinner tip={t('加载中...')} size={32} />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {loadError && (
        <div
          className="flex items-start gap-2 rounded-[var(--md-sys-shape-corner)] border p-3 text-sm"
          style={{
            borderColor: 'var(--md-sys-color-error)',
            backgroundColor: 'var(--md-sys-color-error-container)',
            color: 'var(--md-sys-color-on-error-container)',
          }}
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      <CrawlerLibrariesCard
        refreshToken={libraryToken}
        onChanged={() => {
          void fetchRules()
          void fetchLibraries()
        }}
      />

      {status?.root && (
        <Text type="secondary" className="break-all text-xs">
          {t('规则目录：{{root}}', { root: status.root })}
        </Text>
      )}

      <Card className="p-4 sm:p-5">
        <SectionHeader
          icon={<Upload className="h-4 w-4" />}
          title={t('导入规则包')}
          subtitle={t(
            '在 GUI 里生成规则后导出 JSON，在这里导入即可让本机具备全网搜片能力；导入立即生效，无需重启'
          )}
        />

        <div className="mt-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => {
                void handlePickFile(event.target.files?.[0])
                event.target.value = ''
              }}
            />
            <Button
              size="sm"
              icon={<FileJson className="h-4 w-4" />}
              onClick={() => fileInputRef.current?.click()}
            >
              {fileName || t('选择 JSON 文件')}
            </Button>
            <div
              className="inline-flex shrink-0 rounded-[var(--md-sys-shape-corner)] border p-0.5"
              style={{ borderColor: 'var(--md-sys-color-outline)' }}
            >
              {(['merge', 'replace'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setMode(value)}
                  className="rounded-[calc(var(--md-sys-shape-corner)-2px)] px-2.5 py-1 text-xs font-medium transition-all"
                  style={{
                    backgroundColor:
                      mode === value
                        ? 'var(--md-sys-color-primary-container)'
                        : 'transparent',
                    color:
                      mode === value
                        ? 'var(--md-sys-color-on-primary-container)'
                        : 'var(--md-sys-color-on-surface)',
                  }}
                >
                  {value === 'merge' ? t('合并') : t('替换')}
                </button>
              ))}
            </div>
            <Switch
              label={t('清空账号绑定')}
              checked={clearAccounts}
              onChange={(event) => setClearAccounts(event.target.checked)}
            />
            <Switch
              label={t('清空房间限制')}
              checked={clearRooms}
              onChange={(event) => setClearRooms(event.target.checked)}
            />
          </div>

          <textarea
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setFileName('')
              setReport(null)
            }}
            placeholder={t('或直接粘贴规则包 JSON 内容')}
            spellCheck={false}
            className="min-h-[120px] w-full resize-y rounded-[var(--md-sys-shape-corner)] border p-3 font-mono text-xs outline-none transition-colors focus:border-[var(--md-sys-color-primary)]"
            style={{
              borderColor: 'var(--md-sys-color-outline)',
              backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
              color: 'var(--md-sys-color-on-surface)',
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={() => void runImport(true)}
              loading={previewing}
              disabled={importing}
            >
              {t('预检')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={handleImportClick}
              loading={importing}
              disabled={previewing}
            >
              {t('确认导入')}
            </Button>
            {text && (
              <Text type="secondary" className="text-xs">
                {t('共 {{count}} 个字符', { count: text.length })}
              </Text>
            )}
          </div>
        </div>

        {report && <ImportReportView report={report} />}
      </Card>

      <Card className="p-4 sm:p-5">
        <SectionHeader
          icon={<Globe2 className="h-4 w-4" />}
          title={t('站点规则')}
          subtitle={t('导入后即刻参与全网搜片；停用的规则不会被搜索')}
          extra={
            <div className="flex flex-wrap items-center gap-2 sm:justify-end">
              <ViewModeToggle value={rulesView} onChange={setRulesView} />
              {/* 刷新紧跟视图切换：窄屏折行时不会孤零零占一行 */}
              <Button
                size="sm"
                icon={<RefreshCw className="h-4 w-4" />}
                onClick={() => void loadAll()}
                title={t('刷新')}
              />
              <Button
                size="sm"
                icon={<Activity className="h-4 w-4" />}
                loading={checking === 'rules'}
                disabled={checking !== '' || rules.length === 0}
                onClick={() => void runAvailabilityCheck('rules')}
              >
                {t('检测可用性')}
              </Button>
              {failedRules.length > 0 ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={checking !== ''}
                  onClick={() => setRemoveConfirm(true)}
                >
                  {t('自动移除不可用')}
                </Button>
              ) : null}
              <Button
                size="sm"
                icon={<Download className="h-4 w-4" />}
                onClick={() => void handleExport()}
                disabled={rules.length === 0}
              >
                {t('导出全部')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                icon={<Trash2 className="h-4 w-4" />}
                onClick={() => setBatchDeleteConfirm(true)}
                disabled={selectedRuleIds.size === 0}
                title={t('删除选中的规则')}
              >
                {t('批量删除')}
              </Button>
            </div>
          }
        />

        {rules.length > 0 && (
          <div
            className="mt-3 flex items-center gap-3 rounded-[var(--md-sys-shape-corner)] border px-3 py-2"
            style={{
              borderColor: 'var(--md-sys-color-outline)',
              backgroundColor: 'var(--glass-bg)',
            }}
          >
            <input
              type="checkbox"
              className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--md-sys-color-primary)]"
              checked={
                rules.length > 0 &&
                rules.every((rule) => selectedRuleIds.has(rule.id))
              }
              onChange={(event) =>
                setSelectedRuleIds(
                  event.target.checked
                    ? new Set(rules.map((rule) => rule.id))
                    : new Set()
                )
              }
            />
            <Text type="secondary" className="text-sm">
              {t('全选 ({{size}} / {{length}})', {
                size: selectedRuleIds.size,
                length: rules.length,
              })}
            </Text>
          </div>
        )}

        <div
          className={cn(
            'mt-3 gap-2',
            rulesView === 'card'
              ? 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3'
              : 'flex flex-col'
          )}
        >
          {rules.length === 0 ? (
            <EmptyState
              icon={<Globe2 className="h-8 w-8" />}
              text={t('还没有站点规则，先在上方导入一个规则包')}
            />
          ) : (
            rules.map((rule) =>
              rulesView === 'card' ? (
                <RuleCard
                  key={rule.id}
                  rule={rule}
                  selected={selectedRuleIds.has(rule.id)}
                  status={availability[`rule:${rule.id}`]}
                  onSelect={(checked) => {
                    const next = new Set(selectedRuleIds)
                    if (checked) next.add(rule.id)
                    else next.delete(rule.id)
                    setSelectedRuleIds(next)
                  }}
                  onToggleEnabled={(enabled) =>
                    void handleToggleRule(rule, enabled)
                  }
                  onDelete={() => setDeleteTarget(rule)}
                />
              ) : (
                <div
                  key={rule.id}
                  data-rule-id={rule.id}
                  className={cn(
                    'flex flex-wrap items-center gap-3 rounded-[var(--md-sys-shape-corner)] border p-3',
                    selectedRuleIds.has(rule.id) &&
                      'bg-[var(--md-sys-color-primary-container)]'
                  )}
                  style={{
                    borderColor: selectedRuleIds.has(rule.id)
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                  }}
                >
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--md-sys-color-primary)]"
                    aria-label={t('选择该规则')}
                    checked={selectedRuleIds.has(rule.id)}
                    onChange={(event) => {
                      const next = new Set(selectedRuleIds)
                      if (event.target.checked) {
                        next.add(rule.id)
                      } else {
                        next.delete(rule.id)
                      }
                      setSelectedRuleIds(next)
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Title level={5} className="m-0 truncate text-sm">
                        {rule.name}
                      </Title>
                      {rule.visibility === 'root' && (
                        <Tag color="warning" tinted>
                          {t('仅管理员')}
                        </Tag>
                      )}
                      <Tag tinted>
                        {t('v{{version}}', { version: rule.version })}
                      </Tag>
                      <AvailabilityTag item={availability[`rule:${rule.id}`]} />
                    </div>
                    <Text
                      type="secondary"
                      className="mt-0.5 block truncate text-xs"
                    >
                      {rule.site}
                      {' · '}
                      {t('搜索 {{count}} 次', {
                        count: rule.stats?.searches ?? 0,
                      })}
                    </Text>
                    {rule.stats?.last_error && (
                      <Text
                        className="mt-0.5 block truncate text-xs"
                        style={{ color: 'var(--md-sys-color-error)' }}
                      >
                        {t('最近错误：{{error}}', {
                          error: rule.stats.last_error,
                        })}
                      </Text>
                    )}
                  </div>
                  <Switch
                    checked={rule.enabled}
                    onChange={(event) =>
                      void handleToggleRule(rule, event.target.checked)
                    }
                    aria-label={t('启用该规则')}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Trash2 className="h-4 w-4" />}
                    onClick={() => setDeleteTarget(rule)}
                    title={t('删除')}
                  />
                </div>
              )
            )
          )}
        </div>
      </Card>

      <Card className="p-4 sm:p-5">
        <SectionHeader
          icon={<Globe2 className="h-4 w-4" />}
          title={t('内置库来源')}
          subtitle={t(
            '这些条目在各自的库里执行；导入后编译成本地规则，可以在这里编辑'
          )}
          extra={
            <div className="flex flex-wrap items-center gap-2 sm:justify-end">
              <ViewModeToggle value={sourcesView} onChange={setSourcesView} />
              {/* 刷新紧跟视图切换：窄屏折行时不会孤零零占一行 */}
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw className="h-4 w-4" />}
                onClick={() => void fetchLibraries()}
                title={t('刷新')}
              />
              <Button
                size="sm"
                icon={<Activity className="h-4 w-4" />}
                loading={checking === 'sources'}
                disabled={checking !== '' || librarySourceRows.length === 0}
                onClick={() => void runAvailabilityCheck('sources')}
              >
                {t('检测可用性')}
              </Button>
              {failedSources.length > 0 ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={checking !== ''}
                  onClick={() => setRemoveConfirm(true)}
                >
                  {t('自动移除不可用')}
                </Button>
              ) : null}
              {libraries.some(
                (library) => (library.disabledSources ?? []).length > 0
              ) ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setRestoreOpen(true)}
                >
                  {t('恢复已移除')}
                </Button>
              ) : null}
            </div>
          }
        />
        <div
          className={cn(
            'mt-3 gap-2',
            sourcesView === 'card'
              ? 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3'
              : 'flex flex-col'
          )}
        >
          {(() => {
            // hghub 的源是第三方插件包，无法编译为站点规则，整体跳过
            const rows = libraries
              .filter(
                (library) => library.id !== 'local' && library.id !== 'hghub'
              )
              .flatMap((library) =>
                (library.sources ?? []).map((source) => ({ library, source }))
              )
            if (rows.length === 0) {
              return (
                <EmptyState
                  icon={<Globe2 className="h-8 w-8" />}
                  text={t('内置库暂无来源，先在「来源库」里配置地址或导入插件')}
                />
              )
            }
            return rows.map(({ library, source }) => {
              const imported = rules.some((rule) => rule.name === source.name)
              const busy = importingSource === `${library.id}:${source.name}`
              if (sourcesView === 'card') {
                return (
                  <SourceCard
                    key={`${library.id}:${source.id}`}
                    sourceName={source.name}
                    libraryName={library.name}
                    description={library.description}
                    imported={imported}
                    busy={busy}
                    status={availability[`source:${library.id}:${source.id}`]}
                    onImport={() =>
                      void handleImportSource(library.id, source.name)
                    }
                  />
                )
              }
              return (
                <div
                  key={`${library.id}:${source.id}`}
                  className="flex flex-wrap items-center gap-3 rounded-[var(--md-sys-shape-corner)] border p-3"
                  style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Title level={5} className="m-0 truncate text-sm">
                        {source.name}
                      </Title>
                      <Tag tinted>{library.name}</Tag>
                      {imported && <Tag color="success">{t('已导入')}</Tag>}
                      <AvailabilityTag
                        item={availability[`source:${library.id}:${source.id}`]}
                      />
                    </div>
                    <Text type="secondary" className="mt-0.5 block text-xs">
                      {library.description}
                    </Text>
                  </div>
                  {!imported && (
                    <Button
                      size="sm"
                      loading={busy}
                      onClick={() =>
                        void handleImportSource(library.id, source.name)
                      }
                    >
                      {t('导入')}
                    </Button>
                  )}
                </div>
              )
            })
          })()}
        </div>
      </Card>

      {/* 破坏性操作用 danger 确认按钮 */}
      <Modal
        open={replaceConfirm}
        onClose={() => setReplaceConfirm(false)}
        title={t('确认替换全部规则？')}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setReplaceConfirm(false)}
              disabled={importing}
            >
              {t('取消')}
            </Button>
            <Button
              variant="danger"
              loading={importing}
              onClick={() => {
                setReplaceConfirm(false)
                void runImport(false)
              }}
            >
              {t('替换并导入')}
            </Button>
          </>
        }
      >
        <Text>
          {t(
            '替换会先清空当前 {{count}} 条规则，再导入包内规则。清空前会自动备份到规则目录，仍建议确认包内容无误。',
            { count: rules.length }
          )}
        </Text>
      </Modal>

      <Modal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title={t('删除规则')}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteTarget(null)}>
              {t('取消')}
            </Button>
            <Button variant="danger" onClick={() => void handleDelete()}>
              {t('删除')}
            </Button>
          </>
        }
      >
        <Text>
          {t('确定删除「{{name}}」？删除后该站点将不再参与全网搜片。', {
            name: deleteTarget?.name ?? '',
          })}
        </Text>
      </Modal>

      <Modal
        open={batchDeleteConfirm}
        onClose={() => setBatchDeleteConfirm(false)}
        title={t('批量删除规则')}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setBatchDeleteConfirm(false)}
              disabled={batchDeleting}
            >
              {t('取消')}
            </Button>
            <Button
              variant="danger"
              loading={batchDeleting}
              disabled={batchDeleting}
              onClick={() => void handleBatchDelete()}
            >
              {t('删除')}
            </Button>
          </>
        }
      >
        <Text>
          {t('确定要删除选中的 {{count}} 条规则吗？此操作不可撤销。', {
            count: selectedRuleIds.size,
          })}
        </Text>
      </Modal>

      <Modal
        open={removeConfirm}
        onClose={() => setRemoveConfirm(false)}
        title={t('移除不可用项')}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setRemoveConfirm(false)}
              disabled={removing}
            >
              {t('取消')}
            </Button>
            <Button
              variant="danger"
              loading={removing}
              onClick={() => void runAutoRemove()}
            >
              {t('移除')}
            </Button>
          </>
        }
      >
        <Text className="block text-sm">
          {t(
            '将删除 {{count}} 个检测失败的条目：站点规则直接移除，内置库源记入移除名单（同一订阅里的其它源不受影响）。',
            {
              count: failedRules.length + failedSources.length,
            }
          )}
        </Text>
      </Modal>

      <Modal
        open={restoreOpen}
        onClose={() => setRestoreOpen(false)}
        title={t('已移除的源')}
        footer={
          <Button variant="secondary" onClick={() => setRestoreOpen(false)}>
            {t('关闭')}
          </Button>
        }
      >
        <div className="flex flex-col gap-3">
          {libraries
            .filter((library) => (library.disabledSources ?? []).length > 0)
            .map((library) => (
              <div
                key={library.id}
                className="rounded-[var(--md-sys-shape-corner)] border p-3"
                style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <Text className="text-sm font-medium">{library.name}</Text>
                  <Button
                    size="sm"
                    loading={restoringId === library.id}
                    onClick={() => void restoreDisabledSources(library)}
                  >
                    {t('全部恢复')}
                  </Button>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {(library.disabledSources ?? []).map((source) => (
                    <button
                      key={source}
                      type="button"
                      disabled={Boolean(restoringId)}
                      onClick={() =>
                        void restoreDisabledSources(library, source)
                      }
                      className="rounded-full border border-[var(--md-sys-color-outline-variant)] px-2 py-1 text-xs text-[var(--md-sys-color-on-surface-variant)] hover:border-[var(--md-sys-color-primary)] disabled:opacity-40"
                    >
                      {source}
                    </button>
                  ))}
                </div>
              </div>
            ))}
        </div>
      </Modal>
    </div>
  )
}
