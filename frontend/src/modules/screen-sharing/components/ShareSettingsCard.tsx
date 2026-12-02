/** 共享参数卡片：开始共享前与共享中共用同一份受控设置 */
import { useState } from 'react'
import {
  Camera,
  Check,
  ChevronDown,
  Gauge,
  Monitor,
  MonitorPlay,
  Video,
  Volume2,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/Input'
import { Select } from '@/components/ui/Select'
import { Switch } from '@/components/ui/Switch'
import { Paragraph, Text } from '@/components/ui/Typography'
import type { CaptureDevice } from '../core/capture-devices'
import {
  AUDIO_BITRATE_OPTIONS,
  DEGRADATION_OPTIONS,
  FRAME_RATE_OPTIONS,
  QUALITY_PRESETS,
  RESOLUTION_OPTIONS,
  matchQualityPreset,
  type QualityPresetId,
  type ResolutionPreset,
} from '../constants'
import {
  MIN_CUSTOM_FRAMERATE,
  isPresetFramerate,
  maxFramerateForResolution,
  normalizeFramerateInput,
} from '../utils/frame-rate'
import type {
  CaptureSource,
  WebrtcShareMediaSettings,
} from '../utils/mediaSettingsStorage'
import { t } from '@/i18n'

/** 帧率下拉「自定义」哨兵值，真实帧率为数字 */
const FRAME_RATE_CUSTOM = 'custom'

export interface ShareSettingsCardProps {
  settings: WebrtcShareMediaSettings
  /** 共享中可热改的项受限 */
  isSharing: boolean
  /** 热切换分辨率时禁用档位选择防重入 */
  switchingResolution?: boolean
  /** 正在热切换采集源（屏幕 ↔ 摄像头）。 */
  switchingSource?: boolean
  /** 可选摄像头，未授权时 label 为空 */
  cameras?: CaptureDevice[]
  /** 紧凑间距，用于行高受限的控制卡片区 */
  compact?: boolean
  /** 两栏布局（左画面右声音），仅开始共享前的中区使用；窄区仍竖排 */
  split?: boolean
  onPresetChange: (id: QualityPresetId) => void
  onResolutionChange: (preset: ResolutionPreset) => void
  onFrameRateChange: (fps: number) => void
  onDegradationChange: (preference: RTCDegradationPreference) => void
  onAudioBitrateChange: (bitrate: number) => void
  onSystemAudioChange: (enabled: boolean) => void
  onMicrophoneChange: (enabled: boolean) => void
  /** 切换采集源（屏幕 / 摄像头）。 */
  onCaptureSourceChange: (source: CaptureSource) => void
  /** 换摄像头设备。 */
  onCameraDeviceChange: (deviceId: string) => void
}

/** 分组描边色，横竖分隔线共用 */
const HAIRLINE =
  'color-mix(in srgb, var(--md-sys-color-outline-variant) 55%, transparent)'

/** 组间低对比分隔线 */
function Divider(): JSX.Element {
  return (
    <div
      className="my-3 h-px shrink-0"
      style={{
        backgroundColor: HAIRLINE,
      }}
    />
  )
}

/** 一行小标题：primary 色图标 + 文案。 */
function SectionTitle({
  icon,
  label,
}: {
  icon: React.ReactNode
  label: string
}): JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-[var(--md-sys-color-primary)]">{icon}</span>
      <Text className="text-xs font-medium">{label}</Text>
    </div>
  )
}

/** 卡片内轻量分段控件：无阴影光晕，选中项仅抬一档表面色 */
function MiniSegmented({
  options,
  value,
  onChange,
  disabled = false,
}: {
  options: { value: string; label: React.ReactNode }[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}): JSX.Element {
  return (
    <div
      role="group"
      aria-disabled={disabled}
      className={cn(
        'flex w-full items-center gap-0.5 rounded-lg p-0.5',
        'bg-[var(--md-sys-color-surface-container-high)]',
        disabled && 'pointer-events-none opacity-50'
      )}
    >
      {options.map((option) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            disabled={disabled || active}
            aria-pressed={active}
            className={cn(
              'flex min-w-0 flex-1 items-center justify-center gap-1 rounded-[7px] px-1.5 py-1',
              'text-xs font-medium transition-colors',
              active
                ? 'bg-[var(--md-sys-color-surface)] text-[var(--md-sys-color-on-surface)] shadow-sm ring-1 ring-[var(--md-sys-color-outline-variant)]'
                : 'text-[var(--md-sys-color-on-surface-variant)] hover:text-[var(--md-sys-color-on-surface)]'
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/** 行式设置项：左标签（可带辅助说明）、右控件；children 省略时是纯文本行。 */
function SettingRow({
  label,
  hint,
  children,
}: {
  label: string
  hint?: React.ReactNode
  children?: React.ReactNode
}): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <Text className="text-xs leading-tight">{label}</Text>
        {hint && (
          <Paragraph
            type="secondary"
            className="m-0 mt-0.5 text-[10px] leading-tight"
          >
            {hint}
          </Paragraph>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

export function ShareSettingsCard({
  settings,
  isSharing,
  switchingResolution = false,
  switchingSource = false,
  cameras = [],
  compact = false,
  split = false,
  onPresetChange,
  onResolutionChange,
  onFrameRateChange,
  onDegradationChange,
  onAudioBitrateChange,
  onSystemAudioChange,
  onMicrophoneChange,
  onCaptureSourceChange,
  onCameraDeviceChange,
}: ShareSettingsCardProps): JSX.Element {
  // 细项默认收起，收起时仍显示参数摘要，避免挤出「开始共享」
  const [advanced, setAdvanced] = useState(false)
  const activePreset = matchQualityPreset(settings)
  const isCamera = settings.captureSource === 'camera'
  const summary = `${settings.resolutionPreset.toUpperCase()} · ${settings.frameRate}fps`
  const audioOption = AUDIO_BITRATE_OPTIONS.find(
    (option) => option.value === settings.maxAudioBitrate
  )
  // 未授权时 label 为空，用序号占位
  const cameraOptions = [
    { label: t('默认摄像头'), value: '' },
    ...cameras.map((device, index) => ({
      label: device.label || t('摄像头 {{index}}', { index: index + 1 }),
      value: device.id,
    })),
  ]
  const gap = compact ? 'gap-2' : 'gap-2.5'

  // 非预设帧率（含手填的 144）视为自定义
  // 输入框非受控：用 key 重挂代替 effect 同步草稿；失焦 / 回车一次性提交，避免逐次改采集约束
  const [customFrameRateOpen, setCustomFrameRateOpen] = useState(false)
  const [frameRateInputNonce, setFrameRateInputNonce] = useState(0)
  const maxFrameRate = maxFramerateForResolution(settings.resolutionPreset)
  const showCustomFrameRate =
    customFrameRateOpen || !isPresetFramerate(settings.frameRate)

  const handleFrameRateSelect = (value: string) => {
    if (value === FRAME_RATE_CUSTOM) {
      setCustomFrameRateOpen(true)
      return
    }
    setCustomFrameRateOpen(false)
    onFrameRateChange(Number(value))
  }

  const commitFrameRate = (raw: string) => {
    const next = normalizeFramerateInput(raw, maxFrameRate)
    setFrameRateInputNonce((nonce) => nonce + 1)
    if (next === null) return
    // 填到预设值则退回预设下拉
    setCustomFrameRateOpen(!isPresetFramerate(next))
    if (next !== settings.frameRate) onFrameRateChange(next)
  }

  const frameRateOptions = [
    ...FRAME_RATE_OPTIONS.map((option) => ({
      label: option.label,
      value: String(option.value),
    })),
    { label: t('自定义'), value: FRAME_RATE_CUSTOM },
  ]

  // 四组 JSX 复用，避免竖排与两栏各维护一份
  const screenGroup = (
    <div className={cn('flex flex-col', gap)}>
      <SectionTitle
        icon={<Video className="h-3.5 w-3.5" />}
        label={t('共享画面')}
      />
      <MiniSegmented
        options={[
          {
            value: 'screen',
            label: (
              <>
                <Monitor className="h-3.5 w-3.5" />
                {t('屏幕')}
              </>
            ),
          },
          {
            value: 'camera',
            label: (
              <>
                <Camera className="h-3.5 w-3.5" />
                {t('摄像头')}
              </>
            ),
          },
        ]}
        value={settings.captureSource}
        onChange={(value) => onCaptureSourceChange(value as CaptureSource)}
        disabled={switchingSource}
      />
      {isCamera && (
        <Select
          options={cameraOptions}
          value={settings.cameraDeviceId}
          onChange={(value) => onCameraDeviceChange(value)}
          size="sm"
          disabled={switchingSource}
        />
      )}
      {switchingSource && (
        <Paragraph type="secondary" className="m-0 text-[10px] leading-tight">
          {t('正在切换采集源...')}
        </Paragraph>
      )}
    </div>
  )

  const qualityGroup = (
    <div className={cn('flex flex-col', gap)}>
      <SectionTitle
        icon={<MonitorPlay className="h-3.5 w-3.5" />}
        label={t('画质档位')}
      />
      <div className="grid grid-cols-3 gap-2">
        {QUALITY_PRESETS.map((preset) => {
          const selected = activePreset === preset.id
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => {
                // 选档位时收起自定义帧率输入，避免下拉仍显示「自定义」
                setCustomFrameRateOpen(false)
                onPresetChange(preset.id)
              }}
              disabled={switchingResolution}
              aria-pressed={selected}
              title={t(preset.hintKey)}
              className={cn(
                'relative flex flex-col items-center gap-1 rounded-xl border px-2 py-2.5',
                'transition-colors disabled:opacity-60',
                'bg-[var(--md-sys-color-surface)]',
                selected
                  ? 'border-[var(--md-sys-color-primary)] shadow-sm'
                  : 'border-[var(--md-sys-color-outline-variant)] hover:border-[var(--md-sys-color-outline)]'
              )}
            >
              {selected && (
                <Check className="absolute right-1.5 top-1.5 h-3 w-3 text-[var(--md-sys-color-primary)]" />
              )}
              <span className="text-xs font-medium leading-none">
                {t(preset.labelKey)}
              </span>
              <span className="whitespace-nowrap text-[10px] leading-none tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
                {preset.resolutionPreset.toUpperCase()} · {preset.frameRate}
                fps
              </span>
            </button>
          )
        })}
      </div>
      <Paragraph type="secondary" className="m-0 text-[10px] leading-tight">
        {activePreset
          ? t(QUALITY_PRESETS.find((item) => item.id === activePreset)!.hintKey)
          : t('自定义参数：下面的细项不再对应任何一个档位')}
      </Paragraph>
    </div>
  )

  const advancedGroup = (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={() => setAdvanced((value) => !value)}
        aria-expanded={advanced}
        className="-mx-1 flex w-full items-center justify-between gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-[var(--md-sys-color-surface-container-high)]/60"
      >
        <span className="flex items-center gap-1.5 text-[var(--md-sys-color-primary)]">
          <Gauge className="h-3.5 w-3.5" />
          <Text className="text-xs font-medium">{t('详细参数')}</Text>
        </span>
        <span className="flex items-center gap-1.5">
          {!advanced && (
            <span className="text-[10px] tabular-nums text-[var(--md-sys-color-on-surface-variant)]">
              {summary}
            </span>
          )}
          <ChevronDown
            className={cn(
              'h-3.5 w-3.5 text-[var(--md-sys-color-on-surface-variant)] transition-transform',
              advanced && 'rotate-180'
            )}
          />
        </span>
      </button>

      {advanced && (
        <div
          className="glass mt-2 flex flex-col gap-3 rounded-xl border p-3"
          style={{
            borderColor:
              'color-mix(in srgb, var(--md-sys-color-outline-variant) 45%, transparent)',
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <label className="flex min-w-0 flex-col gap-1">
              <Text type="secondary" className="text-[10px] leading-none">
                {t('分辨率')}
              </Text>
              <Select
                options={RESOLUTION_OPTIONS}
                value={settings.resolutionPreset}
                onChange={(value) =>
                  onResolutionChange(value as ResolutionPreset)
                }
                disabled={switchingResolution}
                size="sm"
              />
            </label>
            <label className="flex min-w-0 flex-col gap-1">
              <Text type="secondary" className="text-[10px] leading-none">
                {t('帧率')}
              </Text>
              <Select
                options={frameRateOptions}
                value={
                  showCustomFrameRate
                    ? FRAME_RATE_CUSTOM
                    : String(settings.frameRate)
                }
                onChange={handleFrameRateSelect}
                size="sm"
              />
            </label>
          </div>

          {showCustomFrameRate && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Input
                  key={`${settings.frameRate}-${frameRateInputNonce}`}
                  className="w-[4.5rem]"
                  size="sm"
                  type="number"
                  inputMode="numeric"
                  min={MIN_CUSTOM_FRAMERATE}
                  max={maxFrameRate}
                  step={1}
                  defaultValue={String(settings.frameRate)}
                  onBlur={(event) => commitFrameRate(event.target.value)}
                  onKeyDown={(event) => {
                    // number 输入框靠 blur 提交，回车主动失焦
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                  aria-label={t('自定义帧率')}
                />
                <Text type="secondary" className="text-[10px] leading-none">
                  fps
                </Text>
                <Text
                  type="secondary"
                  className="ml-auto text-[10px] leading-none tabular-nums"
                >
                  {`${MIN_CUSTOM_FRAMERATE}–${maxFrameRate}`}
                </Text>
              </div>
              <Paragraph
                type="secondary"
                className="m-0 text-[10px] leading-tight"
              >
                {t('按此帧率采集与发送，实测值见「房间状态」的采集帧率')}
              </Paragraph>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <Text type="secondary" className="text-[10px] leading-none">
              {t('画面偏好')}
            </Text>
            <MiniSegmented
              options={DEGRADATION_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              value={settings.degradationPreference}
              onChange={(value) =>
                onDegradationChange(value as RTCDegradationPreference)
              }
            />
            <Paragraph
              type="secondary"
              className="m-0 text-[10px] leading-tight"
            >
              {t(
                DEGRADATION_OPTIONS.find(
                  (option) => option.value === settings.degradationPreference
                )?.hintKey ?? '带宽不足时牺牲什么'
              )}
            </Paragraph>
          </div>

          <Paragraph
            type="secondary"
            className="m-0 border-t pt-2 text-[10px] leading-tight"
            style={{
              borderColor:
                'color-mix(in srgb, var(--md-sys-color-outline-variant) 55%, transparent)',
            }}
          >
            {switchingResolution
              ? t('正在重新采集...')
              : isSharing
                ? t('共享中改这些项即时生效，观众无感')
                : t('共享中也可随时调整')}
          </Paragraph>
        </div>
      )}
    </div>
  )

  const audioGroup = (
    <div className={cn('flex flex-col', gap)}>
      <SectionTitle
        icon={<Volume2 className="h-3.5 w-3.5" />}
        label={t('声音')}
      />
      <SettingRow
        label={t('共享系统音频')}
        hint={
          isCamera
            ? t('摄像头没有系统声；观众听到的声音来自麦克风')
            : isSharing
              ? t('系统音频需要先结束共享才能改；麦克风与音频码率可以随时调')
              : undefined
        }
      >
        <Switch
          checked={settings.shareSystemAudio}
          onChange={(e) => onSystemAudioChange(e.target.checked)}
          disabled={isSharing || isCamera}
          aria-label={t('共享系统音频')}
        />
      </SettingRow>
      <div className="flex flex-col gap-1.5">
        <SettingRow
          label={t('音频码率')}
          hint={
            audioOption
              ? `${audioOption.value / 1000} kbps · ${t(audioOption.hintKey)}`
              : undefined
          }
        />
        <MiniSegmented
          options={AUDIO_BITRATE_OPTIONS.map((option) => ({
            value: String(option.value),
            label: t(option.labelKey),
          }))}
          value={String(settings.maxAudioBitrate)}
          onChange={(value) => onAudioBitrateChange(Number(value))}
        />
      </div>
      <SettingRow label={t('共享麦克风')}>
        <Switch
          checked={settings.shareMicrophone}
          onChange={(e) => onMicrophoneChange(e.target.checked)}
          aria-label={t('共享麦克风')}
        />
      </SettingRow>
    </div>
  )

  // 两栏左画面右声音，窄屏退回单栏
  if (split) {
    return (
      <div className="grid w-full min-w-0 grid-cols-1 gap-x-6 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col">
          {screenGroup}
          <Divider />
          {qualityGroup}
          <Divider />
          {advancedGroup}
        </div>
        <div
          className="mt-3 flex min-w-0 flex-col border-t pt-3 sm:mt-0 sm:border-l sm:border-t-0 sm:pl-6 sm:pt-0"
          style={{ borderColor: HAIRLINE }}
        >
          {audioGroup}
        </div>
      </div>
    )
  }

  return (
    <div className="flex w-full min-w-0 flex-col">
      {screenGroup}
      <Divider />
      {qualityGroup}
      <Divider />
      {advancedGroup}
      <Divider />
      {audioGroup}
    </div>
  )
}
