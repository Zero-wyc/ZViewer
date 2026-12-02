import { useEffect, useState } from 'react'
import { ExternalLink, MessagesSquare, MonitorSmartphone } from 'lucide-react'
import { openCliSetupPage, useCliAgent } from '@/hooks/useCliAgent'
import { DEFAULT_DANMAKU_STYLE, useDanmakuStore } from '@/store/danmakuStore'
import {
  DanmakuAdvancedSettings,
  DanmakuStylePanel,
} from '@/modules/danmaku/components/DanmakuStylePanel'
import { FontPickerPanel } from '@/components/ui/FontPicker'
import { getBilibiliUserInfo } from '@/modules/bilibili/bilibiliApi'
import {
  normalizeBgVideoFit,
  normalizeBiliCoverShape,
  normalizeBiliLikeFavTitle,
  useMusicSettingsStore,
} from '../store-settings'
import { cn } from '@/lib/utils'
import { CloudModal } from './CloudModal'
import { TinySlider } from './TinySlider'
import { t } from '@/i18n'

/**
 * 黑底弹窗内 MD3 弹幕面板的令牌覆盖：组件消费 --md-sys-color-*，
 * 这里按弹窗白主题把 primary 覆写为白
 */
const DANMAKU_PANEL_TOKEN_OVERRIDES = {
  '--md-sys-color-on-surface': '#ececf0',
  '--md-sys-color-on-surface-variant': '#c6c6ce',
  '--md-sys-color-outline': '#8f8f97',
  '--md-sys-color-outline-variant': 'rgba(255, 255, 255, 0.24)',
  '--md-sys-color-primary': '#ffffff',
  '--md-sys-color-on-primary': '#000000',
  '--md-sys-color-primary-container': 'rgba(255, 255, 255, 0.92)',
  '--md-sys-color-on-primary-container': '#0a0a0a',
  '--md-sys-color-secondary-container': 'rgba(255, 255, 255, 0.14)',
  '--md-sys-color-on-secondary-container': '#f2f2f5',
  '--md-sys-color-surface': '#141418',
  '--md-sys-color-surface-container-high': 'rgba(255, 255, 255, 0.08)',
  '--md-sys-color-surface-container-highest': 'rgba(255, 255, 255, 0.12)',
  '--glass-bg': 'rgba(255, 255, 255, 0.08)',
} as React.CSSProperties

/**
 * 歌词页快捷设置：背景模糊与压暗、CLI 高画质、弹幕等，改动即时持久化
 * 点遮罩或 Esc 关闭
 */
export function PlayerSettingsModal({ onDismiss }: { onDismiss: () => void }) {
  const coverBlur = useMusicSettingsStore((s) => s.coverBlur)
  const coverBlurLevel = useMusicSettingsStore((s) => s.coverBlurLevel)
  const videoBlurLevel = useMusicSettingsStore((s) => s.videoBlurLevel)
  const bgDim = useMusicSettingsStore((s) => s.bgDim)
  const uiOpacity = useMusicSettingsStore((s) => s.uiOpacity)
  /** UI 毛玻璃模糊浓度（px，0-40，默认 12） */
  const uiBlurLevel = useMusicSettingsStore((s) => s.uiBlurLevel)
  const musicVideoCli = useMusicSettingsStore((s) => s.musicVideoCli)
  /** 视频背景分辨率（B站 qn，0=自动）：CLI DASH 与服务器 DASH 双轨共用 */
  const musicVideoQn = useMusicSettingsStore((s) => s.musicVideoQn)
  /** 服务器解析 DASH 模式（仅 CLI 路径未生效时使用），变更即重解析 */
  const musicVideoServerDash = useMusicSettingsStore(
    (s) => s.musicVideoServerDash
  )
  const bgVideoFit = normalizeBgVideoFit(
    useMusicSettingsStore((s) => s.bgVideoFit)
  )
  const biliCoverShape = normalizeBiliCoverShape(
    useMusicSettingsStore((s) => s.biliCoverShape)
  )
  /** B站 红心收藏的收藏夹名 */
  const biliLikeFavTitle = normalizeBiliLikeFavTitle(
    useMusicSettingsStore((s) => s.biliLikeFavTitle)
  )
  const lyricBlur = useMusicSettingsStore((s) => s.lyricBlur)
  const lyricBlurLevel = useMusicSettingsStore((s) => s.lyricBlurLevel)
  const setSettings = useMusicSettingsStore((s) => s.set)

  // CLI 在服务器全局注册，房间内开启开关即生效；连接状态由 useCliAgent 检测
  const cliAgent = useCliAgent()
  const cliAvailable = cliAgent.available
  /** CLI 启用即锁定播放模式：已连接走 CLI DASH，未连接回退服务器 MP4 */
  const cliVideoLocked = musicVideoCli
  /** 分辨率选择器：CLI DASH 或服务器 DASH 时显示；MP4 固定 720P 不显示 */
  const qnSelectorVisible =
    (musicVideoCli && cliAvailable) || (!musicVideoCli && musicVideoServerDash)
  // 大会员状态用于过滤会员档分辨率，普通账号最高 1080P
  const [biliVip, setBiliVip] = useState(false)
  useEffect(() => {
    if (!qnSelectorVisible) return
    let cancelled = false
    void getBilibiliUserInfo().then((info) => {
      if (cancelled) return
      const vip = info?.vipStatus === 1
      setBiliVip(vip)
      // 非大会员时会员档回落自动
      if (!vip) {
        const s = useMusicSettingsStore.getState()
        if (s.musicVideoQn > 80) s.set({ musicVideoQn: 0 })
      }
    })
    return () => {
      cancelled = true
    }
  }, [qnSelectorVisible])

  // 弹幕设置与一起看共用 danmakuStore，跨页持久化
  const biliDanmakuEnabled = useMusicSettingsStore((s) => s.biliDanmakuEnabled)
  const biliDanmakuAboveUi = useMusicSettingsStore((s) => s.biliDanmakuAboveUi)
  const danmakuStyle = useDanmakuStore((s) => s.style)
  const setDanmakuStyle = useDanmakuStore((s) => s.setStyle)
  const setDanmakuFilters = useDanmakuStore((s) => s.setFilters)
  const setDanmakuAdvanced = useDanmakuStore((s) => s.setAdvancedStyle)
  const resetDanmakuStyle = useDanmakuStore((s) => s.resetStyle)
  const [danmakuAdvancedOpen, setDanmakuAdvancedOpen] = useState(false)
  const [danmakuFontOpen, setDanmakuFontOpen] = useState(false)

  // 收藏夹名行内编辑：Enter / 失焦保存，Escape 放弃，空值回默认 Music
  const [favTitleEditing, setFavTitleEditing] = useState(false)
  const [favTitleDraft, setFavTitleDraft] = useState(biliLikeFavTitle)
  const commitFavTitle = () => {
    setSettings({ biliLikeFavTitle: normalizeBiliLikeFavTitle(favTitleDraft) })
    setFavTitleEditing(false)
  }

  return (
    /* 遮罩、动画与内容挂载闸门由 CloudModal 承载 */
    <CloudModal
      width="min(340px, calc(100vw - 32px))"
      height="min(674px, calc(100vh - 120px))"
      onClose={onDismiss}
    >
      {(unfoldDone) => (
        <>
          {/* 标题与 SETTING 水印 */}
          <div className="relative border-b border-white/70 px-5 pb-3 pt-4">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -left-1 top-2 select-none text-[56px] font-black leading-none tracking-tight text-[rgba(255,255,255,0.08)]"
            >
              SETTING
            </span>
            <p className="relative text-center text-[15px] font-bold text-white">
              {t('设置')}
            </p>
          </div>
          {/* 展开动画结束后挂载设置内容，超出面板高度滚动 */}
          {unfoldDone && (
            <div className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
              {/* 毛玻璃封面背景 */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                <span className="text-[13px] font-bold text-white">
                  {t('毛玻璃封面背景')}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={coverBlur}
                  aria-label={t('毛玻璃封面背景')}
                  onClick={() => setSettings({ coverBlur: !coverBlur })}
                  className="relative h-5 w-9 shrink-0 rounded-full transition-colors"
                  style={{
                    backgroundColor: coverBlur
                      ? '#ffffff'
                      : 'rgba(255, 255, 255, 0.22)',
                  }}
                >
                  <span
                    className="absolute top-0.5 h-4 w-4 rounded-full transition-all duration-200"
                    style={{
                      left: coverBlur ? '18px' : '2px',
                      backgroundColor: coverBlur ? '#000000' : '#ffffff',
                    }}
                  />
                </button>
              </div>
              {/* 封面模糊度，0 视为关闭 */}
              <div className="px-5 py-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[13px] font-bold text-white">
                    {t('封面模糊度')}
                  </span>
                  <span className="text-[12px] font-bold tabular-nums text-white/70">
                    {coverBlur ? `${coverBlurLevel}px` : t('关闭')}
                  </span>
                </div>
                <TinySlider
                  value={coverBlurLevel}
                  min={0}
                  max={100}
                  step={1}
                  onChange={(v) =>
                    setSettings({ coverBlurLevel: v, coverBlur: v > 0 })
                  }
                />
              </div>
              {/* 视频背景模糊，0 为关闭 */}
              <div className="px-5 py-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[13px] font-bold text-white">
                    {t('视频背景模糊')}
                  </span>
                  <span className="text-[12px] font-bold tabular-nums text-white/70">
                    {videoBlurLevel > 0 ? `${videoBlurLevel}px` : t('关闭')}
                  </span>
                </div>
                <TinySlider
                  value={videoBlurLevel}
                  min={0}
                  max={40}
                  step={1}
                  onChange={(v) => setSettings({ videoBlurLevel: v })}
                />
              </div>
              {/* 背景压暗 */}
              <div className="px-5 py-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[13px] font-bold text-white">
                    {t('背景压暗')}
                  </span>
                  <span className="text-[12px] font-bold tabular-nums text-white/70">
                    {bgDim > 0 ? `${bgDim}%` : t('关闭')}
                  </span>
                </div>
                <TinySlider
                  value={bgDim}
                  min={0}
                  max={100}
                  step={1}
                  onChange={(v) => setSettings({ bgDim: v })}
                />
              </div>
              {/* UI 透明度：播放卡与歌词面板整体淡出，冰霜层保留模糊 */}
              <div className="px-5 py-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[13px] font-bold text-white">
                    {t('UI 透明度')}
                  </span>
                  <span className="text-[12px] font-bold tabular-nums text-white/70">
                    {uiOpacity < 100 ? `${uiOpacity}%` : t('默认')}
                  </span>
                </div>
                <TinySlider
                  value={uiOpacity}
                  min={30}
                  max={100}
                  step={5}
                  onChange={(v) => setSettings({ uiOpacity: v })}
                />
              </div>
              {/* UI 模糊浓度，0 为无毛玻璃，默认 12px */}
              <div className="px-5 py-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[13px] font-bold text-white">
                    {t('UI 模糊浓度')}
                  </span>
                  <span className="text-[12px] font-bold tabular-nums text-white/70">
                    {uiBlurLevel > 0 ? `${uiBlurLevel}px` : t('关闭')}
                  </span>
                </div>
                <TinySlider
                  value={uiBlurLevel}
                  min={0}
                  max={40}
                  step={1}
                  onChange={(v) => setSettings({ uiBlurLevel: v })}
                />
              </div>
              {/* CLI 高画质代理：开关、连接状态与配置页入口 */}
              <div
                className="mx-5 my-3 rounded-lg p-3"
                style={{
                  backgroundColor: 'rgba(255, 255, 255, 0.06)',
                  border: '0.5px solid rgba(255, 255, 255, 0.12)',
                }}
              >
                <div className="flex items-center gap-1.5">
                  <div
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
                    style={{
                      background:
                        'linear-gradient(135deg, rgba(255,255,255,0.16), rgba(255,255,255,0.05))',
                    }}
                  >
                    <MonitorSmartphone
                      className="h-3 w-3"
                      style={{ color: 'rgba(255, 255, 255, 0.85)' }}
                    />
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="text-[10px] font-bold leading-tight text-white">
                      {t('CLI 高画质代理')}
                    </span>
                    <span className="text-[8px] font-medium uppercase tracking-wide text-white/40">
                      LOCAL PROXY
                    </span>
                  </div>
                  {/* 连接状态：已连接、启用未连、未启用 */}
                  <div className="flex items-center gap-1">
                    <span
                      className="inline-block h-1 w-1 rounded-full"
                      style={{
                        backgroundColor: cliAvailable
                          ? '#ffffff'
                          : musicVideoCli
                            ? '#ff6b6b'
                            : 'rgba(255, 255, 255, 0.3)',
                        boxShadow: cliAvailable
                          ? '0 0 4px rgba(255, 255, 255, 0.9)'
                          : 'none',
                      }}
                    />
                    <span className="text-[9px] font-medium text-white/50">
                      {cliAvailable
                        ? t('已连接')
                        : musicVideoCli
                          ? t('未连接')
                          : t('未启用')}
                    </span>
                  </div>
                </div>
                {/* 关闭 / 启用 */}
                <div className="mt-2 grid grid-cols-2 gap-1">
                  <button
                    type="button"
                    onClick={() => setSettings({ musicVideoCli: false })}
                    className={cn(
                      'rounded-md py-1 text-[10px] font-semibold transition-all',
                      !musicVideoCli
                        ? 'bg-white text-black shadow-sm'
                        : 'bg-white/10 text-white/60 hover:bg-white/15'
                    )}
                  >
                    {t('关闭')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSettings({ musicVideoCli: true })}
                    className={cn(
                      'rounded-md py-1 text-[10px] font-semibold transition-all',
                      musicVideoCli
                        ? 'bg-white text-black shadow-sm'
                        : 'bg-white/10 text-white/60 hover:bg-white/15'
                    )}
                  >
                    {t('启用')}
                  </button>
                </div>
                <div className="mt-1 text-[9px] leading-snug text-white/50">
                  {musicVideoCli
                    ? cliAvailable
                      ? t('已连接本地代理 {{value}}', {
                          value: cliAgent.agentInfo?.version ?? '',
                        })
                      : t(
                          '已启用但未检测到本地 CLI，请先启动本地代理以获取高画质视频背景'
                        )
                    : t('使用本地 ZViewer CLI 获取大会员等高画质视频背景')}
                </div>
                {/* 分辨率：CLI DASH 与服务器 DASH 共用，MP4 不显示；超出权限时自动降档 */}
                {qnSelectorVisible && (
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold text-white/70">
                      {t('分辨率')}
                    </span>
                    <select
                      value={musicVideoQn}
                      onChange={(e) =>
                        setSettings({ musicVideoQn: Number(e.target.value) })
                      }
                      className="max-w-[60%] flex-1 rounded-md bg-white/10 px-2 py-1 text-[10px] font-semibold text-white outline-none transition-colors hover:bg-white/15 focus:bg-white/15"
                      style={{
                        border: '0.5px solid rgba(255, 255, 255, 0.2)',
                        colorScheme: 'dark',
                      }}
                      title={t('视频背景清晰度（实际档位受账号权限限制）')}
                    >
                      <option value={0}>{t('自动（跟随账号）')}</option>
                      {(biliVip
                        ? [
                            [125, t('HDR 真彩')],
                            [120, t('4K 超清')],
                            [116, t('1080P 60帧')],
                            [112, t('1080P 高码率')],
                          ]
                        : []
                      )
                        .concat([
                          [80, t('1080P 高清')],
                          [64, t('720P 高清')],
                          [32, t('480P 清晰')],
                          [16, t('360P 流畅')],
                        ] as Array<[number, string]>)
                        .map(([qn, label]) => (
                          <option key={qn} value={qn}>
                            {label}
                          </option>
                        ))}
                    </select>
                  </div>
                )}
                <button
                  type="button"
                  onClick={openCliSetupPage}
                  className="mt-2 flex w-full items-center justify-center gap-1 rounded-md bg-white/5 px-2 py-1 text-[10px] font-semibold text-white/60 transition-colors hover:bg-white/10"
                  style={{ border: '0.5px solid rgba(255, 255, 255, 0.2)' }}
                >
                  <ExternalLink className="h-3 w-3" />
                  {t('打开 CLI 配置页')}
                </button>
                {/* 播放模式：CLI 启用即锁定；变更触发视频背景重解析 */}
                <div className="mt-2">
                  <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-white/40">
                    {t('播放模式')}
                  </div>
                  <div
                    className={cn(
                      'grid grid-cols-2 gap-1 rounded-lg bg-white/10 p-0.5',
                      cliVideoLocked && 'opacity-40'
                    )}
                  >
                    <button
                      type="button"
                      disabled={cliVideoLocked}
                      onClick={() =>
                        setSettings({ musicVideoServerDash: true })
                      }
                      className={cn(
                        'rounded-md py-1 text-[10px] font-semibold transition-all',
                        cliVideoLocked || musicVideoServerDash
                          ? 'bg-white text-black shadow-sm'
                          : 'text-white/60 hover:bg-white/10'
                      )}
                    >
                      {t('DASH 高画质')}
                    </button>
                    <button
                      type="button"
                      disabled={cliVideoLocked}
                      onClick={() =>
                        setSettings({ musicVideoServerDash: false })
                      }
                      className={cn(
                        'rounded-md py-1 text-[10px] font-semibold transition-all',
                        !cliVideoLocked && !musicVideoServerDash
                          ? 'bg-white text-black shadow-sm'
                          : 'text-white/60 hover:bg-white/10'
                      )}
                    >
                      {t('MP4 直链')}
                    </button>
                  </div>
                  <div className="mt-1 text-[10px] leading-snug text-white/50">
                    {cliVideoLocked
                      ? cliAvailable
                        ? t('CLI 代理已启用，当前使用本地 DASH 高画质解析')
                        : t(
                            '已启用 CLI 但未连接本地代理，回退服务器 MP4 直链；请启动本地 ZViewer CLI 获取高画质'
                          )
                      : musicVideoServerDash
                        ? t(
                            'DASH 分离流，清晰度由上方「分辨率」选择决定（自动=跟随账号）'
                          )
                        : t('MP4 直链，seek 流畅，清晰度通常 480P/720P')}
                  </div>
                </div>
              </div>
              {/* 背景显示方式，点击循环切换 */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                <span className="min-w-0">
                  <span className="block text-[13px] font-bold text-white">
                    {t('背景显示方式')}
                  </span>
                  <span className="mt-0.5 block text-[11px] font-medium text-white/50">
                    {t('视频背景铺满屏幕的方式')}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setSettings({
                      bgVideoFit:
                        bgVideoFit === 'contain'
                          ? 'cover'
                          : bgVideoFit === 'cover'
                            ? 'fill'
                            : 'contain',
                    })
                  }
                  className="w-[76px] shrink-0 rounded-full px-2 py-1.5 text-xs font-bold transition-opacity hover:opacity-70"
                  style={{ backgroundColor: '#ffffff', color: '#000000' }}
                  title={t('点击切换：完整显示 → 裁切铺满 → 拉伸填充')}
                  aria-label={t('切换背景显示方式')}
                >
                  {bgVideoFit === 'contain'
                    ? t('完整显示')
                    : bgVideoFit === 'cover'
                      ? t('裁切铺满')
                      : t('拉伸填充')}
                </button>
              </div>
              {/* B站封面形状，点击循环切换 */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                <span className="min-w-0">
                  <span className="block text-[13px] font-bold text-white">
                    {t('B站封面形状')}
                  </span>
                  <span className="mt-0.5 block text-[11px] font-medium text-white/50">
                    {t('哔哩哔哩歌曲封面的显示裁剪方式')}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setSettings({
                      biliCoverShape:
                        biliCoverShape === 'original' ? 'square' : 'original',
                    })
                  }
                  className="w-[76px] shrink-0 rounded-full px-2 py-1.5 text-xs font-bold transition-opacity hover:opacity-70"
                  style={{ backgroundColor: '#ffffff', color: '#000000' }}
                  title={t('点击切换：原版（长方形）↔ 正方形（居中裁剪）')}
                  aria-label={t('切换 B站封面形状')}
                >
                  {biliCoverShape === 'original' ? t('原版') : t('正方形')}
                </button>
              </div>
              {/* 红心收藏夹，不存在时后端自动创建 */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                <span className="min-w-0">
                  <span className="block text-[13px] font-bold text-white">
                    {t('红心收藏夹')}
                  </span>
                  <span className="mt-0.5 block text-[11px] font-medium text-white/50">
                    {t('点击红心收藏 B站 视频的目标收藏夹，不存在时自动创建')}
                  </span>
                </span>
                {favTitleEditing ? (
                  <input
                    autoFocus
                    value={favTitleDraft}
                    onChange={(e) => setFavTitleDraft(e.target.value)}
                    onBlur={commitFavTitle}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitFavTitle()
                      if (e.key === 'Escape') setFavTitleEditing(false)
                    }}
                    className="h-[30px] w-[130px] shrink-0 rounded-full px-3 text-xs font-bold outline-none"
                    style={{ backgroundColor: '#ffffff', color: '#000000' }}
                    aria-label={t('红心收藏夹名称')}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setFavTitleDraft(biliLikeFavTitle)
                      setFavTitleEditing(true)
                    }}
                    className="min-w-[76px] max-w-[130px] shrink-0 truncate rounded-full px-3 py-1.5 text-xs font-bold transition-opacity hover:opacity-70"
                    style={{ backgroundColor: '#ffffff', color: '#000000' }}
                    title={t('点击编辑收藏夹名称（留空恢复默认 Music）')}
                    aria-label={t('编辑红心收藏夹名称')}
                  >
                    {biliLikeFavTitle}
                  </button>
                )}
              </div>
              {/* 歌词模糊，仅非当前行 */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5">
                <span className="text-[13px] font-bold text-white">
                  {t('歌词模糊')}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={lyricBlur}
                  aria-label={t('歌词模糊')}
                  onClick={() => setSettings({ lyricBlur: !lyricBlur })}
                  className="relative h-5 w-9 shrink-0 rounded-full transition-colors"
                  style={{
                    backgroundColor: lyricBlur
                      ? '#ffffff'
                      : 'rgba(255, 255, 255, 0.22)',
                  }}
                >
                  <span
                    className="absolute top-0.5 h-4 w-4 rounded-full transition-all duration-200"
                    style={{
                      left: lyricBlur ? '18px' : '2px',
                      backgroundColor: lyricBlur ? '#000000' : '#ffffff',
                    }}
                  />
                </button>
              </div>
              {/* 歌词模糊浓度，拖到 0 关闭 */}
              <div className="px-5 py-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[13px] font-bold text-white">
                    {t('歌词模糊浓度')}
                  </span>
                  <span className="text-[12px] font-bold tabular-nums text-white/70">
                    {lyricBlurLevel > 0 ? `${lyricBlurLevel}px` : t('关闭')}
                  </span>
                </div>
                <TinySlider
                  value={lyricBlurLevel}
                  min={0}
                  max={10}
                  step={0.5}
                  onChange={(v) =>
                    setSettings({ lyricBlurLevel: v, lyricBlur: v > 0 })
                  }
                />
              </div>
              {/* B站弹幕：样式与一起看共用 danmakuStore */}
              <div
                className="mx-5 my-3 rounded-lg p-3"
                style={{
                  backgroundColor: 'rgba(255, 255, 255, 0.06)',
                  border: '0.5px solid rgba(255, 255, 255, 0.12)',
                }}
              >
                <div className="flex items-center gap-1.5">
                  <div
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
                    style={{
                      background:
                        'linear-gradient(135deg, rgba(255,255,255,0.16), rgba(255,255,255,0.05))',
                    }}
                  >
                    <MessagesSquare
                      className="h-3 w-3"
                      style={{ color: 'rgba(255, 255, 255, 0.85)' }}
                    />
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="text-[10px] font-bold leading-tight text-white">
                      {t('B站弹幕')}
                    </span>
                    <span className="text-[8px] font-medium uppercase tracking-wide text-white/40">
                      DANMAKU
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={biliDanmakuEnabled}
                    aria-label={t('B站弹幕')}
                    onClick={() =>
                      setSettings({ biliDanmakuEnabled: !biliDanmakuEnabled })
                    }
                    className="relative h-5 w-9 shrink-0 rounded-full transition-colors"
                    style={{
                      backgroundColor: biliDanmakuEnabled
                        ? '#ffffff'
                        : 'rgba(255, 255, 255, 0.22)',
                    }}
                  >
                    <span
                      className="absolute top-0.5 h-4 w-4 rounded-full transition-all duration-200"
                      style={{
                        left: biliDanmakuEnabled ? '18px' : '2px',
                        backgroundColor: biliDanmakuEnabled
                          ? '#000000'
                          : '#ffffff',
                      }}
                    />
                  </button>
                </div>
                {/* 弹幕层级：UI 上方或 UI 底部 */}
                {biliDanmakuEnabled && (
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold text-white">
                      {t('弹幕层级')}
                    </span>
                    <div className="grid shrink-0 grid-cols-2 gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setSettings({ biliDanmakuAboveUi: true })
                        }
                        className={cn(
                          'rounded-md px-2.5 py-1 text-[10px] font-semibold transition-all',
                          biliDanmakuAboveUi
                            ? 'bg-white text-black shadow-sm'
                            : 'bg-white/10 text-white/60 hover:bg-white/15'
                        )}
                      >
                        {t('UI 上方')}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setSettings({ biliDanmakuAboveUi: false })
                        }
                        className={cn(
                          'rounded-md px-2.5 py-1 text-[10px] font-semibold transition-all',
                          !biliDanmakuAboveUi
                            ? 'bg-white text-black shadow-sm'
                            : 'bg-white/10 text-white/60 hover:bg-white/15'
                        )}
                      >
                        {t('UI 底部')}
                      </button>
                    </div>
                  </div>
                )}
                {/* 弹幕样式面板，启用时展开 */}
                {biliDanmakuEnabled && (
                  <div className="mt-2" style={DANMAKU_PANEL_TOKEN_OVERRIDES}>
                    <DanmakuStylePanel
                      style={danmakuStyle}
                      setStyle={setDanmakuStyle}
                      resetStyle={resetDanmakuStyle}
                      advancedOpen={danmakuAdvancedOpen}
                      onAdvancedToggle={() => {
                        setDanmakuAdvancedOpen((v) => !v)
                        setDanmakuFontOpen(false)
                      }}
                    />
                    {danmakuAdvancedOpen && (
                      <div className="mt-2 border-t border-white/10 pt-2">
                        <DanmakuAdvancedSettings
                          style={danmakuStyle}
                          setStyle={setDanmakuStyle}
                          setFilters={setDanmakuFilters}
                          setAdvancedStyle={setDanmakuAdvanced}
                          onFontPanelToggle={() =>
                            setDanmakuFontOpen((v) => !v)
                          }
                        />
                        {danmakuFontOpen && (
                          <div className="mt-2 max-h-44 overflow-y-auto rounded-md border border-white/10 bg-black/30 p-1">
                            <FontPickerPanel
                              value={
                                danmakuStyle.advanced.fontFamily ===
                                DEFAULT_DANMAKU_STYLE.advanced.fontFamily
                                  ? ''
                                  : danmakuStyle.advanced.fontFamily
                              }
                              onChange={(v) =>
                                setDanmakuAdvanced({
                                  fontFamily:
                                    v ||
                                    DEFAULT_DANMAKU_STYLE.advanced.fontFamily,
                                })
                              }
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </CloudModal>
  )
}
