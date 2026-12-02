/** 音乐设置页：用户信息、音乐分组设置项与恢复默认；改动即时持久化（zustand persist） */
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, User } from 'lucide-react'
import { apiPost } from '../musicApi'
import { message } from '@/components/ui/message'
import { useMusicStore } from '../store'
import {
  DEFAULT_MUSIC_SETTINGS,
  MUSIC_LEVEL_OPTIONS,
  normalizeDefaultSourcePage,
  normalizeNumberSetting,
  normalizeMusicLevel,
  useMusicSettingsStore,
} from '../store-settings'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

/** 开启确认提示原文 */
const PERFORMANCE_CONFIRM_MESSAGE =
  '开启后此功能会消耗一定性能且可能造成卡顿，确定开启吗？'
const GAPLESS_CONFIRM_MESSAGE =
  '开启后会提前预缓冲下一首音频，可能增加网络流量和内存占用，确定开启吗？'

/** 设置行壳：左名称 + 右控件 */
function SettingOption({
  name,
  children,
}: {
  name: string
  children: React.ReactNode
}) {
  return (
    <div className="mb-8 flex items-center justify-between">
      <div className="text-base font-bold text-[var(--md-sys-color-on-surface)]">
        {name}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

/** toggle 开关：黑色层滑入 + 底层文字反白 */
function SettingToggle({
  on,
  onToggle,
}: {
  on: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="relative block h-[34px] w-[200px] overflow-hidden transition-opacity hover:opacity-90"
      aria-pressed={on}
      title={on ? t('点击关闭') : t('点击开启')}
    >
      {/* 黑色层：开启时滑入盖满 */}
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-0 transition-transform duration-100',
          on ? 'translate-x-0' : '-translate-x-full'
        )}
        style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
      />
      {/* 底层文字：开启时反白 */}
      <span
        className={cn(
          'absolute inset-0 z-[1] flex items-center justify-center px-2.5 text-[13px] font-bold transition-colors duration-200',
          on
            ? 'text-[var(--md-sys-color-surface)]'
            : 'text-[var(--md-sys-color-on-surface)]'
        )}
        style={{
          backgroundColor: on
            ? 'transparent'
            : 'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent)',
        }}
      >
        {on ? t('已开启') : t('已关闭')}
      </span>
    </button>
  )
}

/** 数字输入：blur 时归一化提交，外部值变化时同步草稿 */
function SettingNumberInput({
  value,
  onCommit,
}: {
  value: number
  onCommit: (v: number) => void
}) {
  const [draft, setDraft] = useState(String(value))
  const [prevValue, setPrevValue] = useState(value)
  if (prevValue !== value) {
    setPrevValue(value)
    setDraft(String(value))
  }
  return (
    <input
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const n = Number.parseInt(draft, 10)
        const next = Number.isFinite(n)
          ? normalizeNumberSetting(n, value)
          : value
        onCommit(next)
        setDraft(String(next))
      }}
      inputMode="numeric"
      aria-label={t('数值设置')}
      className="h-[34px] w-[200px] bg-transparent text-center text-[13px] font-bold outline-none transition-opacity hover:opacity-80"
      style={{ color: 'var(--md-sys-color-on-surface)' }}
    />
  )
}

/** 滑块：hover 显示数值气泡，原生 range 透明覆盖 */
function SettingSlider({
  value,
  min,
  max,
  step = 1,
  format,
  onCommit,
}: {
  value: number
  min: number
  max: number
  step?: number
  format: (v: number) => string
  onCommit: (v: number) => void
}) {
  const [dragging, setDragging] = useState(false)
  const clamped = Math.min(max, Math.max(min, value))
  const percent = ((clamped - min) / (max - min)) * 100
  return (
    <div
      className="relative h-[34px] w-[200px]"
      onMouseEnter={() => setDragging(true)}
      onMouseLeave={() => setDragging(false)}
    >
      {/* 数值气泡 */}
      <span
        aria-hidden="true"
        className={cn(
          'absolute -top-[22px] z-[2] -translate-x-1/2 whitespace-nowrap px-1.5 py-[2px] text-[10px] font-bold text-[var(--md-sys-color-surface)] transition-opacity',
          dragging ? 'opacity-100' : 'opacity-0'
        )}
        style={{
          left: `${percent}%`,
          backgroundColor: 'var(--md-sys-color-on-surface)',
        }}
      >
        {format(clamped)}
      </span>
      {/* 轨道与方块 thumb */}
      <div className="absolute inset-x-0 top-1/2 h-[2px] -translate-y-1/2">
        <span
          className="absolute inset-0 h-full w-full"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
          }}
        />
        <span
          className="absolute left-0 top-0 h-full"
          style={{
            width: `${percent}%`,
            backgroundColor: 'var(--md-sys-color-on-surface)',
          }}
        />
      </div>
      <span
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute top-1/2 h-[14px] w-[8px] -translate-x-1/2 -translate-y-1/2 transition-transform',
          dragging ? 'scale-110' : 'scale-100'
        )}
        style={{
          left: `${percent}%`,
          backgroundColor: 'var(--md-sys-color-on-surface)',
        }}
      />
      {/* 原生 range 覆盖捕获拖动 */}
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={clamped}
        onChange={(e) => onCommit(Number(e.target.value))}
        onMouseDown={() => setDragging(true)}
        onMouseUp={() => setDragging(false)}
        aria-label={t('滑块设置')}
        className="absolute inset-0 h-full w-full cursor-pointer appearance-none bg-transparent opacity-0"
      />
    </div>
  )
}

/** 下拉选择：档位按钮 + 选项列表 */
function SettingSelector({
  value,
  options,
  onChange,
}: {
  value: string
  options: ReadonlyArray<{ label: string; value: string }>
  onChange: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const close = (e: PointerEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [open])

  const current = options.find((o) => o.value === value)
  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex h-[34px] w-[200px] items-center justify-center gap-1 text-[13px] font-bold transition-opacity hover:opacity-80"
        style={{ color: 'var(--md-sys-color-on-surface)' }}
        title={current ? t(current.label) : value}
        aria-expanded={open}
      >
        {current ? t(current.label) : value}
        <ChevronDown className="h-3.5 w-3.5 opacity-70" />
      </button>
      {open && (
        <div
          className="zen-dropdown-enter absolute right-0 top-[38px] z-[2100] max-h-[280px] w-[200px] overflow-y-auto rounded-md py-1"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-surface-container) 97%, transparent)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28)',
            border:
              '1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 60%, transparent)',
          }}
        >
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              onClick={() => {
                onChange(o.value)
                setOpen(false)
              }}
              className={cn(
                'flex w-full items-center px-3 py-1.5 text-left text-[13px] font-bold transition-colors hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_8%,transparent)]',
                o.value === value
                  ? 'text-[var(--md-sys-color-primary)]'
                  : 'text-[var(--md-sys-color-on-surface)]'
              )}
            >
              {t(o.label)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** 开启确认弹窗：确定 / 取消 */
function ConfirmDialog({
  text,
  onConfirm,
  onCancel,
}: {
  text: string
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <div
      className="fixed inset-0 z-[3000] flex items-center justify-center bg-black/30"
      onClick={onCancel}
    >
      <div
        className="zen-dropdown-enter w-[360px] p-5"
        style={{
          backgroundColor: 'rgba(0, 0, 0, 0.66)',
          backdropFilter: 'blur(18px) saturate(120%)',
          WebkitBackdropFilter: 'blur(18px) saturate(120%)',
          border: '1px solid rgba(255, 255, 255, 0.12)',
          boxShadow: '0 10px 30px rgba(0, 0, 0, 0.45)',
        }}
        onClick={(e) => e.stopPropagation()}
        role="alertdialog"
        aria-label={t('确认开启')}
      >
        <div className="text-sm font-bold text-white">{t('确定开启')}</div>
        <p className="mt-2 text-xs leading-relaxed text-white/80">{text}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-1.5 text-xs font-bold text-white/80 transition-opacity hover:opacity-70"
          >
            {t('取消')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="bg-white px-4 py-1.5 text-xs font-bold text-black transition-opacity hover:opacity-85"
          >
            {t('确定')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function MusicSettingsPage() {
  const setPage = useMusicStore((s) => s.setPage)
  const loginStatus = useMusicStore((s) => s.loginStatus)
  const setLoginModalOpen = useMusicStore((s) => s.setLoginModalOpen)
  const settings = useMusicSettingsStore()
  const setSettings = settings.set
  /** 待确认的开启操作 */
  const [pendingConfirm, setPendingConfirm] = useState<{
    text: string
    apply: () => void
  } | null>(null)

  /** 已开启直接关；关闭时性能 / 流量类需确认 */
  const toggleWithConfirm = (key: keyof typeof settings, text: string) => {
    if (settings[key] === true) {
      setSettings({ [key]: false } as never)
      return
    }
    setPendingConfirm({
      text,
      apply: () => setSettings({ [key]: true } as never),
    })
  }

  /** 退出网易云账号 */
  const handleLogout = () => {
    void apiPost('/api/music/logout').catch(() => {
      // 网络失败也清空本地态
    })
    useMusicStore.getState().setLoginStatus({ loggedIn: false })
    message.success(t('已退出网易云账号'))
  }

  const avatarUrl = loginStatus.avatarUrl
    ? `${loginStatus.avatarUrl.replace('http://', 'https://')}?param=100y100`
    : null

  return (
    <div className="flex h-full min-h-0 flex-col px-6 pt-6 md:px-8">
      {/* 返回箭头与标题 */}
      <div className="ml-[-8px] mb-[15px] flex h-8 shrink-0 items-center">
        <button
          type="button"
          onClick={() => setPage('home')}
          className="flex h-8 w-8 items-center justify-center p-2 text-[var(--md-sys-color-on-surface)] transition-opacity hover:opacity-70 active:scale-90"
          title={t('返回')}
          aria-label={t('返回')}
        >
          <svg viewBox="0 0 1024 1024" className="h-4 w-4" aria-hidden="true">
            <path
              d="M716.608 1010.112L218.88 512.384 717.376 13.888l45.248 45.248-453.248 453.248 452.48 452.48z"
              fill="currentColor"
            />
          </svg>
        </button>
        <span className="ml-1 text-[17px] font-bold text-[var(--md-sys-color-on-surface)]">
          {t('设置(离开页面以保存设置或')}{' '}
          <button
            type="button"
            className="px-1.5 py-1 text-[15px] transition-opacity hover:opacity-80 active:opacity-60"
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
            }}
            onClick={() => message.success(t('设置已保存'))}
          >
            {t('点击')}
          </button>{' '}
          {t('保存)')}
        </span>
      </div>

      {/* 设置容器：80% 居中，内部滚动 */}
      <div className="zen-scroll mx-auto min-h-0 w-[80%] min-w-[560px] flex-1 overflow-y-auto pb-14">
        <h1 className="m-0 text-[32px] font-bold leading-tight text-[var(--md-sys-color-on-surface)]">
          {t('设置')}
        </h1>

        {/* 用户信息行 */}
        <div
          className="mt-3 flex h-[100px] w-full items-center justify-between px-10"
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent)',
          }}
        >
          {loginStatus.loggedIn ? (
            <>
              <div className="flex items-center">
                {avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt={loginStatus.nickname ?? t('网易云账号')}
                    className="mr-[15px] h-[70px] w-[70px] rounded-full object-cover"
                    draggable={false}
                  />
                ) : (
                  <div
                    className="mr-[15px] flex h-[70px] w-[70px] items-center justify-center rounded-full"
                    style={{
                      backgroundColor:
                        'color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
                    }}
                  >
                    <User
                      className="h-7 w-7"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    />
                  </div>
                )}
                <div className="text-xl font-bold text-[var(--md-sys-color-on-surface)]">
                  {loginStatus.nickname ?? t('网易云用户')}
                </div>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                className="text-sm font-bold text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-80 active:scale-95"
                title={t('退出网易云账号')}
              >
                {t('退出')}
              </button>
            </>
          ) : (
            <>
              <div className="flex items-center">
                <div
                  className="mr-[15px] flex h-[70px] w-[70px] items-center justify-center rounded-full"
                  style={{
                    backgroundColor:
                      'color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
                  }}
                >
                  <User
                    className="h-7 w-7"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  />
                </div>
                <div className="text-xl font-bold text-[var(--md-sys-color-on-surface)]">
                  {t('未登录网易云账号')}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLoginModalOpen(true)}
                className="text-sm font-bold text-[var(--md-sys-color-on-surface)] transition-transform hover:opacity-80 active:scale-95"
              >
                {t('登录')}
              </button>
            </>
          )}
        </div>

        {/* 音乐分组 */}
        <div className="mt-[45px] w-full">
          <h2 className="m-0 text-xl font-bold text-[var(--md-sys-color-on-surface)]">
            {t('音乐')}
          </h2>
          <div
            className="mb-[25px] mt-2 h-[0.5px] w-full"
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 20%, transparent)',
            }}
          />
          {/* 音质选择 */}
          <SettingOption name={t('音质选择')}>
            <SettingSelector
              value={normalizeMusicLevel(settings.level)}
              options={MUSIC_LEVEL_OPTIONS}
              onChange={(v) => setSettings({ level: v })}
            />
          </SettingOption>
          {/* 音源直连，默认关闭 */}
          <SettingOption name={t('音源直连')}>
            <SettingToggle
              on={settings.directSource}
              onToggle={() =>
                setSettings({ directSource: !settings.directSource })
              }
            />
          </SettingOption>
          {/* 背景封面模糊：开启需确认 */}
          <SettingOption name={t('开启背景封面模糊')}>
            <SettingToggle
              on={settings.coverBlur}
              onToggle={() =>
                toggleWithConfirm('coverBlur', PERFORMANCE_CONFIRM_MESSAGE)
              }
            />
          </SettingOption>
          {/* 歌词模糊：开启需确认 */}
          <SettingOption name={t('开启歌词模糊')}>
            <SettingToggle
              on={settings.lyricBlur}
              onToggle={() =>
                toggleWithConfirm('lyricBlur', PERFORMANCE_CONFIRM_MESSAGE)
              }
            />
          </SettingOption>
          {/* 歌词遮罩透明度 / 模糊度 */}
          <SettingOption name={t('歌词遮罩透明度')}>
            <SettingSlider
              value={settings.lyricMaskOpacity}
              min={0}
              max={100}
              format={(v) => `${v}%`}
              onCommit={(v) => setSettings({ lyricMaskOpacity: v })}
            />
          </SettingOption>
          <SettingOption name={t('歌词遮罩模糊度')}>
            <SettingSlider
              value={settings.lyricMaskBlur}
              min={0}
              max={20}
              format={(v) => `${v}px`}
              onCommit={(v) => setSettings({ lyricMaskBlur: v })}
            />
          </SettingOption>
          {/* 显示歌曲翻译 */}
          <SettingOption name={t('显示歌曲翻译')}>
            <SettingToggle
              on={settings.showSongTranslation}
              onToggle={() =>
                setSettings({
                  showSongTranslation: !settings.showSongTranslation,
                })
              }
            />
          </SettingOption>
          {/* 歌曲无缝衔接：开启需确认 */}
          <SettingOption name={t('歌曲无缝衔接')}>
            <SettingToggle
              on={settings.gaplessPlayback}
              onToggle={() =>
                toggleWithConfirm('gaplessPlayback', GAPLESS_CONFIRM_MESSAGE)
              }
            />
          </SettingOption>
          {/* 音量均衡：只压低偏响曲目，不参与同步 */}
          <SettingOption name={t('音量均衡')}>
            <SettingToggle
              on={settings.volumeNormalize}
              onToggle={() =>
                setSettings({ volumeNormalize: !settings.volumeNormalize })
              }
            />
          </SettingOption>
          {/* 音频可视化：开启需确认 */}
          <SettingOption name={t('音频可视化')}>
            <SettingToggle
              on={settings.audioVisualizer}
              onToggle={() =>
                toggleWithConfirm(
                  'audioVisualizer',
                  PERFORMANCE_CONFIRM_MESSAGE
                )
              }
            />
          </SettingOption>
          {/* 视频背景 CLI 高画质：关闭为 720P 直链 */}
          <SettingOption name={t('视频背景 CLI 高画质')}>
            <SettingToggle
              on={settings.musicVideoCli}
              onToggle={() =>
                setSettings({ musicVideoCli: !settings.musicVideoCli })
              }
            />
          </SettingOption>
          {/* B站视频自动连播：顺序播放末尾拉相关推荐 */}
          <SettingOption name={t('B站视频自动连播')}>
            <SettingToggle
              on={settings.biliAutoContinue}
              onToggle={() =>
                setSettings({ biliAutoContinue: !settings.biliAutoContinue })
              }
            />
          </SettingOption>
          {/* 一起听默认页：刷新后的页面恢复优先于本设置 */}
          <SettingOption name={t('进入一起听默认页')}>
            <SettingSelector
              value={normalizeDefaultSourcePage(settings.defaultSourcePage)}
              options={[
                { label: t('网易云音乐'), value: 'netease' },
                { label: t('哔哩哔哩'), value: 'bilibili' },
              ]}
              onChange={(v) =>
                setSettings({
                  defaultSourcePage: v === 'bilibili' ? 'bilibili' : 'netease',
                })
              }
            />
          </SettingOption>
          {/* 数字输入 */}
          <SettingOption name={t('搜索下拉条目数量')}>
            <SettingNumberInput
              value={settings.searchAssistLimit}
              onCommit={(v) =>
                setSettings({
                  searchAssistLimit: normalizeNumberSetting(
                    v,
                    DEFAULT_MUSIC_SETTINGS.searchAssistLimit
                  ),
                })
              }
            />
          </SettingOption>
          <SettingOption name={t('歌词字体大小')}>
            <SettingNumberInput
              value={settings.lyricSize}
              onCommit={(v) =>
                setSettings({
                  lyricSize: normalizeNumberSetting(
                    v,
                    DEFAULT_MUSIC_SETTINGS.lyricSize
                  ),
                })
              }
            />
          </SettingOption>
          <SettingOption name={t('歌词翻译字体大小')}>
            <SettingNumberInput
              value={settings.tlyricSize}
              onCommit={(v) =>
                setSettings({
                  tlyricSize: normalizeNumberSetting(
                    v,
                    DEFAULT_MUSIC_SETTINGS.tlyricSize
                  ),
                })
              }
            />
          </SettingOption>
          <SettingOption name={t('罗马歌词字体大小')}>
            <SettingNumberInput
              value={settings.rlyricSize}
              onCommit={(v) =>
                setSettings({
                  rlyricSize: normalizeNumberSetting(
                    v,
                    DEFAULT_MUSIC_SETTINGS.rlyricSize
                  ),
                })
              }
            />
          </SettingOption>
          <SettingOption name={t('歌词间奏等待时间(单位：秒)')}>
            <SettingNumberInput
              value={settings.lyricInterlude}
              onCommit={(v) =>
                setSettings({
                  lyricInterlude: normalizeNumberSetting(
                    v,
                    DEFAULT_MUSIC_SETTINGS.lyricInterlude
                  ),
                })
              }
            />
          </SettingOption>
        </div>

        {/* 其他分组 */}
        <div className="mt-[45px] w-full">
          <h2 className="m-0 text-xl font-bold text-[var(--md-sys-color-on-surface)]">
            {t('其他')}
          </h2>
          <div
            className="mb-[25px] mt-2 h-[0.5px] w-full"
            style={{
              backgroundColor:
                'color-mix(in srgb, var(--md-sys-color-on-surface) 20%, transparent)',
            }}
          />
          <SettingOption name={t('恢复默认设置')}>
            <button
              type="button"
              onClick={() => {
                settings.reset()
                message.success(t('已恢复默认设置'))
              }}
              className="h-[34px] w-[200px] text-[13px] font-bold transition-opacity hover:opacity-80"
              style={{
                backgroundColor:
                  'color-mix(in srgb, var(--md-sys-color-on-surface) 8%, transparent)',
                color: 'var(--md-sys-color-on-surface)',
              }}
            >
              {t('恢复默认')}
            </button>
          </SettingOption>
        </div>

        {/* 版本行 */}
        <div className="mt-10 flex flex-col items-center">
          <div className="text-sm font-bold tracking-widest text-[var(--md-sys-color-on-surface)]">
            ZVIEWER MUSIC
          </div>
          <p className="mt-1.5 text-xs text-[var(--md-sys-color-on-surface-variant)]">
            {t('设置改动即时生效并保存至本地 · Hydrogen Music 风格复刻')}
          </p>
        </div>
      </div>

      {/* 开启确认弹窗 */}
      {pendingConfirm && (
        <ConfirmDialog
          text={pendingConfirm.text}
          onConfirm={() => {
            pendingConfirm.apply()
            setPendingConfirm(null)
          }}
          onCancel={() => setPendingConfirm(null)}
        />
      )}
    </div>
  )
}
