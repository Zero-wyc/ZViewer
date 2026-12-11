/** 共享设置卡片：常驻下方卡片区，不遮挡画面；设置与动作由 useShareSettingsBridge 提供 */
import { ChevronRight, Settings2, SlidersHorizontal } from 'lucide-react'
import { Tag } from '@/components/ui/Tag'
import { Text } from '@/components/ui/Typography'
import { t } from '@/i18n'
import { ShareSettingsCard } from './ShareSettingsCard'
import { useShareSettingsBridge } from '../store/shareSettingsBridge'

export function ShareSettingsPanel(): JSX.Element | null {
  const binding = useShareSettingsBridge((state) => state.binding)
  // 没有可调会话（观众端 / 一起看 / 一起听）时不渲染卡片
  if (!binding) return null

  const { settings, isSharing, switchingResolution, switchingSource, cameras } =
    binding
  const summary = `${settings.resolutionPreset.toUpperCase()} · ${
    settings.frameRate
  }fps`

  return (
    <div className="glass-card zen-card flex h-full w-full min-w-0 flex-col overflow-hidden rounded-[var(--md-sys-shape-corner)]">
      {/* 卡片头部 */}
      <div className="flex items-center gap-2.5 border-b border-[var(--glass-border)] px-4 py-3">
        <div
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)]"
          style={{ backgroundColor: 'var(--md-sys-color-primary-container)' }}
        >
          <SlidersHorizontal
            className="h-4 w-4"
            style={{ color: 'var(--md-sys-color-on-primary-container)' }}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <Text className="text-sm font-semibold leading-tight">
            {t('共享设置')}
          </Text>
          <Text
            type="secondary"
            className="truncate text-[10px] tabular-nums tracking-wide"
            title={summary}
          >
            {summary}
          </Text>
        </div>
        {isSharing && <Tag color="primary">{t('共享中')}</Tag>}
      </div>

      {/* 内容区独立滚动，否则「声音」组会被挤出可视区 */}
      <div className="zen-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3">
        {/* 捕获设置放最上面：共享中也要能改，改完立刻重采，不用停下来重开 */}
        {binding.capture && (
          <button
            type="button"
            onClick={binding.capture.open}
            disabled={binding.capture.applying}
            className="mb-3 flex w-full shrink-0 items-center gap-2 rounded-[var(--md-sys-shape-corner)] border px-3 py-2 text-left shadow-sm transition-colors hover:brightness-105 disabled:opacity-60"
            style={{
              borderColor: 'var(--md-sys-color-outline)',
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
              color: 'var(--md-sys-color-on-surface)',
            }}
            title={t('捕获设置')}
          >
            <Settings2 className="h-4 w-4 shrink-0 text-[var(--md-sys-color-primary)]" />
            <span className="shrink-0 text-xs font-semibold">
              {t('捕获设置')}
            </span>
            <span className="min-w-0 flex-1 truncate text-[11px] font-medium opacity-80">
              {binding.capture.applying
                ? t('正在应用捕获设置…')
                : binding.capture.summary}
            </span>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" />
          </button>
        )}
        <ShareSettingsCard
          compact
          settings={settings}
          isSharing={isSharing}
          switchingResolution={switchingResolution}
          switchingSource={switchingSource}
          cameras={cameras}
          {...binding.actions}
        />
      </div>
    </div>
  )
}
