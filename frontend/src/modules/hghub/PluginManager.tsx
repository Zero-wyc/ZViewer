import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, Trash2, Upload } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { ConfirmModal, Modal } from '@/components/ui/Modal'
import { Input } from '@/components/ui/Input'
import { InputNumber } from '@/components/ui/InputNumber'
import { Select } from '@/components/ui/Select'
import { Switch } from '@/components/ui/Switch'
import { Tag } from '@/components/ui/Tag'
import { Text } from '@/components/ui/Typography'
import { message } from '@/components/ui/message'
import { t } from '@/i18n'
import {
  deleteHghubPlugin,
  importHghubPlugin,
  listHghubPlugins,
  updateHghubPlugin,
} from './api'
import {
  HGHUB_CATEGORY_LABEL,
  HGHUB_RECOMMENDED_SOURCES,
  recommendedSourceUrl,
  type HghubRecommendedSource,
} from './recommendations'
import type { HghubImportItem, HghubPlugin, HghubSettingField } from './types'

/**
 * HGhub 插件管理（HPP 插件包）。
 *
 * 与三个内置库的「地址列表」不同：这里的单位是插件包，导入的是第三方 JS。
 * 所以界面重点不是配置，而是「装了哪些、有没有跑起来、要不要停用」——
 * 停用后该插件的搜片与解析立刻从来源库里消失，不需要卸载。
 *
 * 安全口径：插件能发任意网络请求，这个弹窗只在管理端（桌面控制台或管理员）
 * 出现，普通观众看不到入口。
 */
export interface HghubPluginManagerProps {
  open: boolean
  onClose: () => void
  /** 插件增删改后通知外部刷新来源库计数。 */
  onChanged?: () => void
}

const textareaClass =
  'w-full rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline)] ' +
  'bg-[var(--md-sys-color-surface-container-high)] px-3 py-2 text-sm ' +
  'text-[var(--md-sys-color-on-surface)] placeholder:text-[var(--md-sys-color-on-surface-variant)] ' +
  'focus:border-[var(--md-sys-color-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--md-sys-color-primary)]'

/** 「全部导入」在忙态里占用的标记，与单个插件的 id 区分开。 */
const RECOMMEND_ALL = '__all__'

/**
 * 导入一个推荐源：先走 GitHub 原站，失败再换 jsDelivr 镜像。
 *
 * 国内直连 raw.githubusercontent.com 时好时坏，让用户自己判断该用哪个域名
 * 不现实；两边是同一份文件，重试一次的成本远低于一次失败后的困惑。
 */
async function importRecommendedSource(id: string) {
  const { primary, mirror } = recommendedSourceUrl(id)
  try {
    return await importHghubPlugin({ url: primary })
  } catch (primaryError) {
    try {
      return await importHghubPlugin({ url: mirror })
    } catch {
      // 两个域名都失败时抛原始错误：镜像只是备胎，主链路的原因更有诊断价值。
      throw primaryError
    }
  }
}

export function HghubPluginManager({
  open,
  onClose,
  onChanged,
}: HghubPluginManagerProps) {
  const [plugins, setPlugins] = useState<HghubPlugin[]>([])
  const [available, setAvailable] = useState(true)
  const [root, setRoot] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [importUrl, setImportUrl] = useState('')
  const [importCode, setImportCode] = useState('')
  const [importing, setImporting] = useState(false)
  /** 正在导入的推荐源 id（批量为 RECOMMEND_ALL）。 */
  const [recommendBusy, setRecommendBusy] = useState('')
  const [batchProgress, setBatchProgress] = useState<{
    done: number
    total: number
  } | null>(null)
  const [confirmBatch, setConfirmBatch] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [removing, setRemoving] = useState<HghubPlugin | null>(null)
  const [editingSettings, setEditingSettings] = useState<HghubPlugin | null>(
    null
  )
  const [settingDraft, setSettingDraft] = useState<Record<string, unknown>>({})

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await listHghubPlugins()
      setPlugins(data.plugins)
      setAvailable(data.available)
      setRoot(data.root)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : t('获取插件列表失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗即拉一次 */
    void load()
  }, [load, open])

  /** 汇报一次导入的结果：手动地址与推荐源共用同一套提示口径。 */
  const reportImport = useCallback((imported: HghubImportItem[]) => {
    const failed = imported.filter((item) => item.error)
    const warned = imported.filter(
      (item) => !item.error && (item.warnings?.length ?? 0) > 0
    )
    if (imported.length === 0) {
      message.info(t('这个地址里没有可导入的插件'))
      return
    }
    if (failed.length > 0) {
      message.error(
        t('{{count}} 个插件导入失败：{{message}}', {
          count: failed.length,
          message: failed[0]?.error ?? '',
        })
      )
    }
    if (imported.length > failed.length) {
      message.success(
        t('已导入 {{count}} 个插件', {
          count: imported.length - failed.length,
        })
      )
    }
    if (warned.length > 0) {
      message.warning(warned[0]?.warnings?.[0] ?? t('插件初始化异常'))
    }
  }, [])

  const runImport = useCallback(
    async (input: { code?: string; url?: string }) => {
      setImporting(true)
      try {
        const { imported } = await importHghubPlugin(input)
        reportImport(imported)
        setImportUrl('')
        setImportCode('')
        await load()
        onChanged?.()
      } catch (err) {
        message.error(err instanceof Error ? err.message : t('导入插件失败'))
      } finally {
        setImporting(false)
      }
    },
    [load, onChanged, reportImport]
  )

  /**
   * 导入推荐源：单个是「点一下就装」，批量的「全部导入」逐个走，
   * 一个个报错而不是整批失败——六个源里挂一个不该把其余五个也丢掉。
   */
  const runRecommended = useCallback(
    async (sources: HghubRecommendedSource[]) => {
      if (sources.length === 0) return
      const single = sources.length === 1
      setRecommendBusy(single ? sources[0].id : RECOMMEND_ALL)
      if (!single) setBatchProgress({ done: 0, total: sources.length })
      const collected: HghubImportItem[] = []
      try {
        for (let i = 0; i < sources.length; i += 1) {
          const source = sources[i]
          try {
            const { imported } = await importRecommendedSource(source.id)
            collected.push(...imported)
          } catch (err) {
            collected.push({
              id: source.id,
              name: t(source.name),
              error: err instanceof Error ? err.message : t('导入插件失败'),
            })
          }
          if (!single) {
            setBatchProgress({ done: i + 1, total: sources.length })
          }
        }
        reportImport(collected)
        if (collected.some((item) => !item.error)) {
          await load()
          onChanged?.()
        }
      } finally {
        setRecommendBusy('')
        setBatchProgress(null)
        setConfirmBatch(false)
      }
    },
    [load, onChanged, reportImport]
  )

  const handleFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return
      try {
        const text = await file.text()
        await runImport({ code: text })
      } catch {
        message.error(t('读取文件失败'))
      }
    },
    [runImport]
  )

  const togglePlugin = useCallback(
    async (plugin: HghubPlugin, enabled: boolean) => {
      setBusyId(plugin.id)
      try {
        await updateHghubPlugin(plugin.id, { enabled })
        message.success(enabled ? t('已启用') : t('已停用'))
        await load()
        onChanged?.()
      } catch (err) {
        message.error(err instanceof Error ? err.message : t('更新插件失败'))
      } finally {
        setBusyId('')
      }
    },
    [load, onChanged]
  )

  const confirmRemove = useCallback(async () => {
    if (!removing) return
    setBusyId(removing.id)
    try {
      await deleteHghubPlugin(removing.id)
      message.success(t('已删除插件'))
      setRemoving(null)
      await load()
      onChanged?.()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t('删除插件失败'))
    } finally {
      setBusyId('')
    }
  }, [load, onChanged, removing])

  const openSettings = useCallback((plugin: HghubPlugin) => {
    setSettingDraft({ ...(plugin.settingsValues ?? {}) })
    setEditingSettings(plugin)
  }, [])

  const saveSettings = useCallback(async () => {
    if (!editingSettings) return
    setBusyId(editingSettings.id)
    try {
      await updateHghubPlugin(editingSettings.id, { settings: settingDraft })
      message.success(t('已保存'))
      setEditingSettings(null)
      await load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t('保存失败'))
    } finally {
      setBusyId('')
    }
  }, [editingSettings, load, settingDraft])

  const settingFields = editingSettings?.settings ?? []

  const installedIds = useMemo(
    () => new Set(plugins.map((plugin) => plugin.id)),
    [plugins]
  )

  const body = useMemo(() => {
    if (!available) {
      return (
        <Text
          className="block text-sm"
          style={{ color: 'var(--md-sys-color-error)' }}
        >
          {t('插件目录不可用（找不到配置目录），插件源暂时无法使用')}
        </Text>
      )
    }
    return (
      <div className="flex flex-col gap-4">
        <div
          className="flex flex-col gap-2 rounded-[var(--md-sys-shape-corner)] border p-3"
          style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <Text className="block text-sm font-medium">
                {t('热门插件源')}
              </Text>
              <Text
                type="secondary"
                className="mt-0.5 block text-xs leading-snug"
              >
                {t('社区合集的常用源，点一下直接装好，不用先找地址。')}
              </Text>
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon={<Download className="h-4 w-4" />}
              loading={recommendBusy === RECOMMEND_ALL}
              disabled={Boolean(recommendBusy) || importing}
              onClick={() => setConfirmBatch(true)}
            >
              {batchProgress
                ? t('导入中 {{done}}/{{total}}', batchProgress)
                : t('全部导入')}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {HGHUB_RECOMMENDED_SOURCES.map((source) => {
              const installed = installedIds.has(source.id)
              return (
                <div
                  key={source.id}
                  className="flex items-center gap-2 rounded-[var(--md-sys-shape-corner)] border px-2.5 py-2"
                  style={{
                    borderColor: 'var(--md-sys-color-outline-variant)',
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                      <Text className="truncate text-sm font-medium">
                        {t(source.name)}
                      </Text>
                      <Tag tinted>
                        {t(HGHUB_CATEGORY_LABEL[source.category])}
                      </Tag>
                      {installed ? (
                        <Tag tinted color="success">
                          {t('已安装')}
                        </Tag>
                      ) : null}
                    </div>
                    <Text
                      type="secondary"
                      className="mt-0.5 block truncate text-[11px]"
                    >
                      {t(source.description)}
                    </Text>
                  </div>
                  <Button
                    size="sm"
                    variant={installed ? 'ghost' : 'secondary'}
                    loading={recommendBusy === source.id}
                    disabled={Boolean(recommendBusy) || importing}
                    onClick={() => void runRecommended([source])}
                  >
                    {installed ? t('更新') : t('导入')}
                  </Button>
                </div>
              )
            })}
          </div>
          <Text type="secondary" className="block text-[11px] leading-snug">
            {t(
              '均为第三方社区插件，导入后立即启用，并能在本机发起网络请求；请只装你信任的来源。'
            )}
          </Text>
        </div>

        <div
          className="flex flex-col gap-2 rounded-[var(--md-sys-shape-corner)] border p-3"
          style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
        >
          <Text className="block text-sm font-medium">{t('导入插件')}</Text>
          <Text type="secondary" className="block text-xs leading-snug">
            {t(
              '支持插件地址、插件列表地址、粘贴源码或选择 .js 文件；导入后立即启用。'
            )}
          </Text>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              value={importUrl}
              onChange={(event) => setImportUrl(event.target.value)}
              placeholder={t('插件或插件列表地址（https://…）')}
            />
            <Button
              variant="primary"
              icon={<Download className="h-4 w-4" />}
              loading={importing}
              disabled={
                importing || Boolean(recommendBusy) || !importUrl.trim()
              }
              onClick={() => void runImport({ url: importUrl.trim() })}
            >
              {t('导入')}
            </Button>
          </div>
          <textarea
            className={textareaClass}
            rows={4}
            value={importCode}
            onChange={(event) => setImportCode(event.target.value)}
            placeholder={t('也可以直接粘贴插件源码（export const meta …）')}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              icon={<Upload className="h-4 w-4" />}
              loading={importing}
              disabled={
                importing || Boolean(recommendBusy) || !importCode.trim()
              }
              onClick={() => void runImport({ code: importCode })}
            >
              {t('导入粘贴的源码')}
            </Button>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--md-sys-color-primary)]">
              <input
                type="file"
                accept=".js,.json,application/javascript,application/json"
                className="sr-only"
                onChange={(event) => {
                  void handleFile(event.target.files?.[0])
                  event.target.value = ''
                }}
              />
              {t('选择文件')}
            </label>
          </div>
        </div>

        {plugins.length === 0 ? (
          <Text type="secondary" className="block text-sm">
            {loading ? t('正在读取…') : t('还没有安装任何插件')}
          </Text>
        ) : (
          <div className="flex flex-col gap-2">
            {plugins.map((plugin) => (
              <div
                key={plugin.id}
                className="flex flex-col gap-2 rounded-[var(--md-sys-shape-corner)] border p-3"
                style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
              >
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <Text className="truncate text-sm font-medium">
                        {plugin.name}
                      </Text>
                      <Tag
                        tinted
                        color={
                          plugin.kind === 'resolver' ? 'warning' : 'default'
                        }
                      >
                        {plugin.kind === 'resolver' ? t('解析器') : t('数据源')}
                      </Tag>
                      <Text type="secondary" className="text-xs">
                        {plugin.version}
                      </Text>
                    </div>
                    <Text type="secondary" className="mt-0.5 block text-xs">
                      {plugin.id}
                      {plugin.description ? ` · ${plugin.description}` : ''}
                    </Text>
                    {plugin.matches?.length ? (
                      <Text type="secondary" className="mt-0.5 block text-xs">
                        {t('处理站点：{{hosts}}', {
                          hosts: plugin.matches.join('、'),
                        })}
                      </Text>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Switch
                      checked={plugin.enabled}
                      disabled={busyId === plugin.id}
                      onChange={(event) =>
                        void togglePlugin(plugin, event.target.checked)
                      }
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Trash2 className="h-4 w-4" />}
                      title={t('删除')}
                      aria-label={t('删除')}
                      disabled={busyId === plugin.id}
                      onClick={() => setRemoving(plugin)}
                    />
                  </div>
                </div>
                {plugin.settings?.length ? (
                  <div className="flex items-center">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => openSettings(plugin)}
                    >
                      {t('插件设置')}
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}

        {root ? (
          <Text type="secondary" className="block text-xs">
            {t('插件目录：{{root}}', { root })}
          </Text>
        ) : null}
        {error ? (
          <Text
            className="block text-xs"
            style={{ color: 'var(--md-sys-color-error)' }}
          >
            {error}
          </Text>
        ) : null}
      </div>
    )
  }, [
    available,
    batchProgress,
    busyId,
    error,
    handleFile,
    importCode,
    importUrl,
    importing,
    installedIds,
    loading,
    openSettings,
    plugins,
    recommendBusy,
    root,
    runImport,
    runRecommended,
    togglePlugin,
  ])

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title={t('HGhub 插件源')}
        className="max-w-2xl"
        footer={
          <>
            <Button variant="secondary" onClick={onClose}>
              {t('关闭')}
            </Button>
            <Button
              variant="primary"
              loading={loading}
              onClick={() => void load()}
            >
              {t('刷新')}
            </Button>
          </>
        }
      >
        {body}
      </Modal>

      <Modal
        open={Boolean(editingSettings)}
        onClose={() => setEditingSettings(null)}
        title={
          editingSettings
            ? t('{{name}} · 设置', { name: editingSettings.name })
            : ''
        }
        className="max-w-lg"
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setEditingSettings(null)}
              disabled={busyId === editingSettings?.id}
            >
              {t('取消')}
            </Button>
            <Button
              variant="primary"
              loading={busyId === editingSettings?.id}
              onClick={() => void saveSettings()}
            >
              {t('保存')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {settingFields.map((field) => (
            <SettingRow
              key={field.key}
              field={field}
              value={settingDraft[field.key]}
              onChange={(value) =>
                setSettingDraft((current) => ({
                  ...current,
                  [field.key]: value,
                }))
              }
            />
          ))}
        </div>
      </Modal>

      <ConfirmModal
        open={Boolean(removing)}
        onClose={() => setRemoving(null)}
        onOk={() => void confirmRemove()}
        onCancel={() => setRemoving(null)}
        title={t('删除插件')}
        okText={t('删除')}
        confirmLoading={busyId === removing?.id}
      >
        <Text className="block text-sm">
          {t(
            '删除后该插件的设置与本地存储一并清空；已加入房间的影片会保留，但可能无法再解析播放。'
          )}
        </Text>
      </ConfirmModal>

      <ConfirmModal
        open={confirmBatch}
        onClose={() => setConfirmBatch(false)}
        onOk={() => void runRecommended(HGHUB_RECOMMENDED_SOURCES)}
        onCancel={() => setConfirmBatch(false)}
        title={t('全部导入热门源')}
        okText={t('全部导入')}
        confirmLoading={recommendBusy === RECOMMEND_ALL}
      >
        <Text className="block text-sm">
          {t(
            '将依次导入 {{count}} 个插件，导入后立即启用。插件能在本机发起网络请求，请确认你信任这些来源。',
            { count: HGHUB_RECOMMENDED_SOURCES.length }
          )}
        </Text>
      </ConfirmModal>
    </>
  )
}

/** SettingRow 渲染一项插件设置（类型由插件声明，宿主只负责显示与收集值）。 */
function SettingRow({
  field,
  value,
  onChange,
}: {
  field: HghubSettingField
  value: unknown
  onChange: (value: unknown) => void
}) {
  const label = (
    <Text className="block text-xs font-medium">
      {field.label || field.key}
    </Text>
  )
  const hint = field.description ? (
    <Text type="secondary" className="mt-0.5 block text-[11px] leading-snug">
      {field.description}
    </Text>
  ) : null

  if (field.type === 'switch') {
    return (
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          {label}
          {hint}
        </div>
        <Switch
          checked={value === true}
          onChange={(event) => onChange(event.target.checked)}
        />
      </div>
    )
  }

  if (field.type === 'select') {
    return (
      <div>
        {label}
        <Select
          className="mt-1"
          value={typeof value === 'string' ? value : ''}
          options={(field.options ?? []).map((option) => ({
            value: option.value,
            label: option.label,
          }))}
          onChange={onChange}
        />
        {hint}
      </div>
    )
  }

  if (field.type === 'number') {
    return (
      <div>
        {label}
        <InputNumber
          className="mt-1"
          min={field.min}
          max={field.max}
          value={typeof value === 'number' ? value : undefined}
          onChange={onChange}
        />
        {hint}
      </div>
    )
  }

  return (
    <div>
      {label}
      <Input
        className="mt-1"
        type={field.type === 'password' ? 'password' : 'text'}
        value={typeof value === 'string' ? value : ''}
        placeholder={field.placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint}
    </div>
  )
}
