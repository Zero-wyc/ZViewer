/** 共享设置卡片：常驻下方卡片区，不遮挡画面；设置与动作由 useShareSettingsBridge 提供 */
import { SlidersHorizontal } from 'lucide-react'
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
