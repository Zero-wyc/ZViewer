import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Check,
  Plus,
  Upload,
  ScanSearch,
  Loader2,
  FolderOpen,
  FileText,
} from 'lucide-react'
import { Input } from '@/components/ui/Input'
import { Switch } from '@/components/ui/Switch'
import { Slider } from '@/components/ui/Slider'
import { Button } from '@/components/ui/Button'
import { FontPickerPanel } from '@/components/ui/FontPicker'
import { cn } from '@/lib/utils'
import {
  useIsLandscapeShort,
  useIsMobile,
  useIsTouch,
} from '@/hooks/useMediaQuery'
import type { SubtitleTrack, EmbeddedTrackInfo } from '@/hooks/useSubtitles'
import {
  DanmakuStylePanel,
  DanmakuAdvancedSettings,
} from '@/modules/danmaku/components/DanmakuStylePanel'
import { AnimatedSidePanel } from './AnimatedSidePanel'
import { SubtitleBrowser } from './SubtitleBrowser'
import { DEFAULT_DANMAKU_STYLE } from '@/store/danmakuStore'
import {
  SUBTITLE_FONT_SCALE_DEFAULT,
  SUBTITLE_FONT_SCALE_MAX,
  SUBTITLE_FONT_SCALE_MIN,
} from '@/modules/subtitles/render-metrics'
import type { SubtitleRendererPreference } from '@/lib/subtitle-renderer-support'
import type {
  DanmakuStyleState,
  DanmakuTypeFilters,
  DanmakuAdvancedStyle,
} from '@/store/danmakuStore'
import type { CommentDockHotkey } from '@/store/playerPrefsStore'
import { t as translate } from '@/i18n'

/** 弹幕默认字体栈（FontPickerPanel 的「默认」项映射值） */
const DANMAKU_DEFAULT_FONT = DEFAULT_DANMAKU_STYLE.advanced.fontFamily

/** 主面板宽度（固定，副面板据此定位） */
const MAIN_PANEL_WIDTH = 260
/** 副面板宽度 */
const SIDE_PANEL_WIDTH = 200
/** 字幕浏览面板宽度 */
const BROWSER_PANEL_WIDTH = 220
/** 字体选择面板宽度 */
const FONT_PANEL_WIDTH = 220
/** 副面板与主面板间距 */
const PANEL_GAP = 8

interface SettingsPanelProps {
  isHost: boolean
  danmakuStyle?: DanmakuStyleState
  subtitleEnabled?: boolean
  subtitleTracks?: SubtitleTrack[]
  activeTrackIndex?: number
  /** 字幕渲染器偏好：libass（默认）/ 兼容模式（HTML） */
  subtitleRendererPreference?: SubtitleRendererPreference
  /** 当前环境是否支持 libass（false 时提示已回退） */
  subtitleLibassSupported?: boolean
  /** 字幕字号：画面高度百分比（2~12） */
  subtitleFontScale?: number
  subtitleOffset?: number
  subtitleShiftX?: number
  subtitleShiftY?: number
  subtitleStrokeWidth?: number
  subtitleShadowBlur?: number
  subtitleFontFamily?: string
  browseMovieId?: number
  onToggleSubtitles?: (enabled: boolean) => void
  onSelectSubtitleTrack?: (index: number) => void
  onAddSubtitleUrl?: (url: string, label?: string) => void
  onAddSubtitleFile?: (file: File) => void
  onAddSubtitleContent?: (
    content: string,
    filename: string,
    format: string
  ) => void
  onChangeSubtitleRendererPreference?: (
    next: SubtitleRendererPreference
  ) => void
  onChangeSubtitleFontScale?: (scale: number) => void
  onChangeSubtitleOffset?: (offset: number) => void
  onChangeSubtitleShiftX?: (shiftX: number) => void
  onChangeSubtitleShiftY?: (shiftY: number) => void
  onChangeSubtitleStrokeWidth?: (strokeWidth: number) => void
  onChangeSubtitleShadowBlur?: (shadowBlur: number) => void
  onChangeSubtitleFontFamily?: (fontFamily: string) => void
  onAutoSearchSubtitles?: () => Promise<number>
  canAutoSearchSubtitles?: boolean
  canLoadEmbeddedSubtitles?: boolean
  /** 列出视频文件的内嵌字幕轨道，仅探测不提取 */
  onListEmbeddedTracks?: () => Promise<EmbeddedTrackInfo[]>
  /** 提取指定一条内嵌字幕轨道并加入播放 */
  onExtractEmbeddedTrack?: (track: EmbeddedTrackInfo) => Promise<number>
  onDanmakuStyleChange?: (updates: Partial<DanmakuStyleState>) => void
  onDanmakuFilterChange?: (updates: Partial<DanmakuTypeFilters>) => void
  onDanmakuAdvancedChange?: (updates: Partial<DanmakuAdvancedStyle>) => void
  onResetDanmakuStyle?: () => void
  /** 双击控制键打开全屏评论区侧边栏，提供时才显示该设置项 */
  commentDockHotkey?: CommentDockHotkey
  onCommentDockHotkeyChange?: (key: CommentDockHotkey) => void
  /** 鼠标移到屏幕右缘自动唤出评论区侧边栏，提供时才显示该开关 */
  commentDockEdgeHover?: boolean
  onCommentDockEdgeHoverChange?: (enabled: boolean) => void
  /** 移动端二级设置页的返回/关闭回调 */
  onClose?: () => void
}

/**
 * 设置面板：字幕 Tab（启用、轨道、加载 URL 或文件、字号）与弹幕样式 Tab
 * 仅房主可编辑字幕；高级设置展开时向左延伸出独立面板，主面板高度不变
 *
 * 移动端（<768px）改为全屏二级页面：播放器容器高度有限且 overflow 裁剪，
 * 浮动面板会被截断、侧滑面板会溢出屏幕，因此整页铺满并把延伸面板改为就地展开
 */
export function SettingsPanel(props: SettingsPanelProps) {
  const {
    isHost,
    danmakuStyle,
    subtitleEnabled,
    subtitleTracks,
    activeTrackIndex,
    subtitleRendererPreference,
    subtitleLibassSupported,
    subtitleFontScale,
    subtitleOffset,
    subtitleShiftX,
    subtitleShiftY,
    subtitleStrokeWidth,
    subtitleShadowBlur,
    subtitleFontFamily,
    browseMovieId,
    onToggleSubtitles,
    onSelectSubtitleTrack,
    onAddSubtitleUrl,
    onAddSubtitleFile,
    onAddSubtitleContent,
    onChangeSubtitleRendererPreference,
    onChangeSubtitleFontScale,
    onChangeSubtitleOffset,
    onChangeSubtitleShiftX,
    onChangeSubtitleShiftY,
    onChangeSubtitleStrokeWidth,
    onChangeSubtitleShadowBlur,
    onChangeSubtitleFontFamily,
    onAutoSearchSubtitles,
    canAutoSearchSubtitles,
    canLoadEmbeddedSubtitles,
    onListEmbeddedTracks,
    onExtractEmbeddedTrack,
    onDanmakuStyleChange,
    onDanmakuFilterChange,
    onDanmakuAdvancedChange,
    onResetDanmakuStyle,
    commentDockHotkey,
    onCommentDockHotkeyChange,
    commentDockEdgeHover,
    onCommentDockEdgeHoverChange,
    onClose,
  } = props

  /** 是否勾选兼容模式（用内置 HTML 渲染） */
  const compatMode = subtitleRendererPreference === 'compat'
  /** libass 生效时，字号/描边/阴影由 ASS 自带样式决定，滑杆置灰 */
  const libassMode =
    subtitleRendererPreference !== 'compat' && subtitleLibassSupported !== false

  const [settingsTab, setSettingsTab] = useState<'subtitle' | 'danmaku'>(
    'danmaku'
  )
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [fontPanelOpen, setFontPanelOpen] = useState(false)
  const [showSubtitleLoader, setShowSubtitleLoader] = useState(false)
  const [subtitleUrlInput, setSubtitleUrlInput] = useState('')
  const [autoSearching, setAutoSearching] = useState(false)
  const [autoSearchMsg, setAutoSearchMsg] = useState('')
  const [embeddedLoading, setEmbeddedLoading] = useState(false)
  const [embeddedMsg, setEmbeddedMsg] = useState('')
  const [embeddedTracks, setEmbeddedTracks] = useState<EmbeddedTrackInfo[]>([])
  const [embeddedListLoading, setEmbeddedListLoading] = useState(false)
  const [extractingIndex, setExtractingIndex] = useState<number | null>(null)
  const [browserOpen, setBrowserOpen] = useState(false)
  const subtitleFileInputRef = useRef<HTMLInputElement>(null)

  const isNarrow = useIsMobile()
  const isLandscapeShort = useIsLandscapeShort()
  const isTouch = useIsTouch()
  /**
   * 是否改用二级设置页
   * 窄屏（手机竖屏）浮动面板会被播放器容器裁掉；手机横屏全屏时窗口只有 ~390px 高，
   * 面板高度 + 控制栏偏移同样溢出，因此触屏矮窗口也一并走整页
   */
  const useSheet = isNarrow || (isLandscapeShort && isTouch)

  // 弹幕/字幕视图由 Tab 决定（观众同样拥有字幕设置 Tab，仅少加载类功能）
  const isDanmakuView = !!danmakuStyle && settingsTab === 'danmaku'
  const isSubtitleView = settingsTab === 'subtitle' || !danmakuStyle
  // 高级设置侧面板：弹幕与字幕各自的内容，复用同一个展开状态
  const showAdvancedPanel = advancedOpen && (isDanmakuView || isSubtitleView)
  // 字体面板与高级设置面板同为向右滑出的延伸面板，互斥
  // 字幕与弹幕 Tab 各自渲染对应的字体内容，切 Tab 时已关闭
  const showFontPanel = fontPanelOpen
  const showBrowserPanel =
    browserOpen && isSubtitleView && browseMovieId != null

  /**
   * 移动端二级设置页的 portal 目标
   * 原生全屏时只有全屏元素子树可见，挂 body 会整页消失，因此全屏时挂到全屏元素
   */
  const sheetHost =
    useSheet && typeof document !== 'undefined'
      ? ((document.fullscreenElement as HTMLElement | null) ?? document.body)
      : null

  const handleAddSubtitleUrl = () => {
    const url = subtitleUrlInput.trim()
    if (!url) return
    onAddSubtitleUrl?.(url)
    setSubtitleUrlInput('')
  }

  const handleSubtitleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    onAddSubtitleFile?.(file)
    e.target.value = ''
  }

  const handleAutoSearch = async () => {
    if (autoSearching || !onAutoSearchSubtitles) return
    setAutoSearching(true)
    setAutoSearchMsg('')
    try {
      const count = await onAutoSearchSubtitles()
      setAutoSearchMsg(
        count > 0
          ? translate('找到 {{count}} 条字幕', { count })
          : translate('未找到字幕')
      )
    } catch {
      setAutoSearchMsg(translate('搜索失败'))
    } finally {
      setAutoSearching(false)
      setTimeout(() => setAutoSearchMsg(''), 3000)
    }
  }

  const handleListEmbedded = async () => {
    if (embeddedListLoading || !onListEmbeddedTracks) return
    setEmbeddedListLoading(true)
    setEmbeddedMsg('')
    try {
      const tracks = await onListEmbeddedTracks()
      setEmbeddedTracks(tracks)
      if (tracks.length === 0) setEmbeddedMsg(translate('未检测到内嵌字幕'))
    } catch {
      setEmbeddedMsg(translate('检测失败'))
    } finally {
      setEmbeddedListLoading(false)
    }
  }

  const handleExtractEmbedded = async (track: EmbeddedTrackInfo) => {
    if (embeddedLoading || !onExtractEmbeddedTrack) return
    setEmbeddedLoading(true)
    setEmbeddedMsg('')
    setExtractingIndex(track.index)
    try {
      const count = await onExtractEmbeddedTrack(track)
      setEmbeddedMsg(
        count > 0
          ? translate('已提取「{{label}}」', { label: track.label })
          : translate('提取失败')
      )
    } catch {
      setEmbeddedMsg(translate('提取失败'))
    } finally {
      setEmbeddedLoading(false)
      setExtractingIndex(null)
      setTimeout(() => setEmbeddedMsg(''), 3000)
    }
  }

  /** Tab 切换：移动端整页布局按钮更高，便于触控 */
  const renderTabs = (mobile: boolean) =>
    danmakuStyle ? (
      <div
        className={cn(
          'grid grid-cols-2 gap-1.5 rounded-lg border p-1',
          mobile ? 'mb-3' : 'mb-1.5'
        )}
        style={{
          backgroundColor: 'var(--glass-bg)',
          borderColor: 'var(--md-sys-color-outline)',
        }}
      >
        {(['subtitle', 'danmaku'] as const).map((tab) => {
          const active = settingsTab === tab
          return (
            <button
              key={tab}
              type="button"
              onClick={() => {
                setSettingsTab(tab)
                setAdvancedOpen(false)
                setBrowserOpen(false)
                setFontPanelOpen(false)
              }}
              className={cn(
                'rounded-md font-medium transition-all',
                mobile ? 'py-2 text-sm' : 'py-1 text-xs',
                active
                  ? 'bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)] shadow-sm'
                  : 'text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-highest)] hover:text-[var(--md-sys-color-on-surface)]'
              )}
            >
              {tab === 'subtitle' ? translate('字幕') : translate('弹幕')}
            </button>
          )
        })}
      </div>
    ) : (
      <div
        className={cn(
          'font-semibold',
          mobile ? 'mb-3 text-sm' : 'mb-1.5 text-xs'
        )}
        style={{ color: 'var(--md-sys-color-on-surface)' }}
      >
        {translate('字幕')}
      </div>
    )

  /** 主内容：字幕设置或弹幕样式 */
  const mainContent =
    settingsTab === 'subtitle' || !danmakuStyle ? (
      <>
        <div className="flex items-center justify-between py-0.5">
          <span
            className="text-xs"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {translate('启用字幕')}
          </span>
          <Switch
            checked={!!subtitleEnabled}
            onChange={(e) => onToggleSubtitles?.(e.target.checked)}
          />
        </div>
        {subtitleEnabled && subtitleTracks && subtitleTracks.length > 0 && (
          <div className="mt-1">
            <div
              className="mb-1 text-[11px] font-medium uppercase tracking-wide"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              {translate('字幕轨道')}
            </div>
            <div className="flex flex-col gap-0.5">
              {subtitleTracks.map((track, i) => {
                const active = i === (activeTrackIndex ?? -1)
                return (
                  <button
                    key={i}
                    type="button"
                    onClick={() => onSelectSubtitleTrack?.(i)}
                    className={cn(
                      'flex items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                      active
                        ? 'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]'
                        : 'text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                    )}
                  >
                    <span className="truncate">{track.label}</span>
                    {active && <Check className="h-3 w-3 shrink-0" />}
                  </button>
                )
              })}
            </div>
          </div>
        )}
        {subtitleEnabled && (
          <>
            {/* 加载字幕：URL、文件、自动识别、内嵌提取、目录浏览，仅房主可见
                观众的字幕数据来自房主广播，无需也无权加载 */}
            {isHost && (
              <div
                className="mt-1 border-t pt-1"
                style={{
                  borderColor:
                    'color-mix(in srgb, var(--md-sys-color-outline) 30%, transparent)',
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setShowSubtitleLoader((v) => !v)
                    setBrowserOpen(false)
                  }}
                  className="flex w-full items-center justify-between rounded-md px-1 py-0.5 text-xs transition-colors hover:bg-[var(--md-sys-color-surface-container-highest)]"
                  style={{
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  <span>{translate('加载字幕')}</span>
                  <ChevronDown
                    className={cn(
                      'h-3 w-3 transition-transform',
                      showSubtitleLoader && 'rotate-180'
                    )}
                  />
                </button>
                {showSubtitleLoader && (
                  <div className="mt-1 space-y-1">
                    <div className="flex items-center gap-1">
                      <Input
                        size="sm"
                        value={subtitleUrlInput}
                        onChange={(e) => setSubtitleUrlInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            handleAddSubtitleUrl()
                          }
                        }}
                        placeholder={translate(
                          'https://.../sub.vtt 或 .srt/.ass'
                        )}
                        className="flex-1"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        className="h-7 w-7 shrink-0 p-0"
                        disabled={!subtitleUrlInput.trim()}
                        onClick={handleAddSubtitleUrl}
                        icon={<Plus className="h-3.5 w-3.5" />}
                      />
                    </div>
                    <input
                      ref={subtitleFileInputRef}
                      type="file"
                      accept=".vtt,.srt,.ass,.ssa,.smi,.sami,.sub"
                      className="hidden"
                      onChange={handleSubtitleFileChange}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-7 w-full justify-center gap-1 text-xs"
                      icon={<Upload className="h-3 w-3" />}
                      onClick={() => subtitleFileInputRef.current?.click()}
                    >
                      {translate('上传文件')}
                    </Button>
                    {canAutoSearchSubtitles && onAutoSearchSubtitles && (
                      <>
                        <div
                          className="border-t pt-1"
                          style={{
                            borderColor:
                              'color-mix(in srgb, var(--md-sys-color-outline) 20%, transparent)',
                          }}
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-7 w-full justify-center gap-1 text-xs"
                          disabled={autoSearching}
                          icon={
                            autoSearching ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <ScanSearch className="h-3 w-3" />
                            )
                          }
                          onClick={handleAutoSearch}
                        >
                          {autoSearching
                            ? translate('搜索中...')
                            : translate('自动识别字幕')}
                        </Button>
                        {autoSearchMsg && (
                          <div
                            className="text-center text-[10px]"
                            style={{
                              color:
                                autoSearchMsg === '搜索失败'
                                  ? 'var(--md-sys-color-error)'
                                  : 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            {autoSearchMsg}
                          </div>
                        )}
                      </>
                    )}
                    {canLoadEmbeddedSubtitles &&
                      onListEmbeddedTracks &&
                      onExtractEmbeddedTrack && (
                        <>
                          <div
                            className="border-t pt-1"
                            style={{
                              borderColor:
                                'color-mix(in srgb, var(--md-sys-color-outline) 20%, transparent)',
                            }}
                          />
                          <Button
                            variant="secondary"
                            size="sm"
                            className="h-7 w-full justify-center gap-1 text-xs"
                            disabled={embeddedListLoading || embeddedLoading}
                            icon={
                              embeddedListLoading ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <FileText className="h-3 w-3" />
                              )
                            }
                            onClick={handleListEmbedded}
                          >
                            {embeddedListLoading
                              ? translate('检测中...')
                              : translate('内嵌字幕轨道')}
                          </Button>
                          {embeddedTracks.length > 0 && (
                            <div className="mt-1 flex flex-col gap-0.5">
                              <div
                                className="text-[11px] font-medium uppercase tracking-wide"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                {translate('可提取轨道')}
                              </div>
                              {embeddedTracks.map((t) => {
                                const extracting = extractingIndex === t.index
                                return (
                                  <button
                                    key={t.index}
                                    type="button"
                                    disabled={embeddedLoading}
                                    onClick={() => handleExtractEmbedded(t)}
                                    className={cn(
                                      'flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                                      extracting
                                        ? 'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)]'
                                        : 'text-[var(--md-sys-color-on-surface)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                                    )}
                                  >
                                    <span className="truncate">{t.label}</span>
                                    <span className="ml-auto shrink-0 text-[10px] text-[var(--md-sys-color-on-surface-variant)]">
                                      {t.codecName}
                                    </span>
                                    {extracting && (
                                      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                                    )}
                                  </button>
                                )
                              })}
                            </div>
                          )}
                          {embeddedMsg && (
                            <div
                              className="text-center text-[10px]"
                              style={{
                                color:
                                  embeddedMsg === '提取失败' ||
                                  embeddedMsg === '检测失败'
                                    ? 'var(--md-sys-color-error)'
                                    : 'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              {embeddedMsg}
                            </div>
                          )}
                        </>
                      )}
                    {canAutoSearchSubtitles &&
                      browseMovieId != null &&
                      onAddSubtitleContent && (
                        <Button
                          variant={browserOpen ? 'primary' : 'secondary'}
                          size="sm"
                          className="h-7 w-full justify-center gap-1 text-xs"
                          icon={<FolderOpen className="h-3 w-3" />}
                          onClick={() => {
                            setBrowserOpen((v) => !v)
                            setAdvancedOpen(false)
                            setFontPanelOpen(false)
                          }}
                        >
                          {browserOpen
                            ? translate('关闭浏览')
                            : translate('浏览目录')}
                        </Button>
                      )}
                  </div>
                )}
              </div>
            )}
            {/* 高级设置入口，字号、偏移、位移与字体都在延伸面板中 */}
            {(onChangeSubtitleFontScale ||
              onChangeSubtitleOffset ||
              onChangeSubtitleShiftX ||
              onChangeSubtitleFontFamily) && (
              <button
                type="button"
                onClick={() => {
                  setAdvancedOpen((v) => !v)
                  setBrowserOpen(false)
                  setFontPanelOpen(false)
                }}
                className={cn(
                  'mt-1 flex w-full items-center justify-center gap-1 rounded-md border py-1 text-xs font-medium transition-all active:brightness-95',
                  advancedOpen
                    ? 'bg-[var(--md-sys-color-primary-container)] text-[var(--md-sys-color-on-primary-container)] border-transparent'
                    : 'text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                )}
                style={{ borderColor: 'var(--md-sys-color-outline)' }}
              >
                {advancedOpen
                  ? translate('收起高级设置')
                  : translate('高级设置')}
                <ChevronRight
                  className={cn(
                    'h-3.5 w-3.5 transition-transform',
                    advancedOpen && 'rotate-180'
                  )}
                />
              </button>
            )}
          </>
        )}
      </>
    ) : (
      <DanmakuStylePanel
        style={danmakuStyle!}
        setStyle={onDanmakuStyleChange ?? (() => {})}
        resetStyle={onResetDanmakuStyle ?? (() => {})}
        advancedOpen={advancedOpen}
        onAdvancedToggle={() => {
          setAdvancedOpen((v) => !v)
          setBrowserOpen(false)
          setFontPanelOpen(false)
        }}
      />
    )

  /** 高级设置内容：桌面端放进右侧延伸面板，移动端在下方就地展开 */
  const advancedContent = isDanmakuView ? (
    <>
      <DanmakuAdvancedSettings
        style={danmakuStyle!}
        setStyle={onDanmakuStyleChange ?? (() => {})}
        setFilters={onDanmakuFilterChange ?? (() => {})}
        setAdvancedStyle={onDanmakuAdvancedChange ?? (() => {})}
        onFontPanelToggle={() => {
          setAdvancedOpen(false)
          setFontPanelOpen((v) => !v)
        }}
      />
      {/* 全屏右缘唤出开关与双击控制键键位，开关在上、键位在下 */}
      {onCommentDockHotkeyChange && (
        <div className="mt-2 border-t border-[var(--md-sys-color-outline-variant)] pt-2">
          {onCommentDockEdgeHoverChange && (
            <div className="flex items-center justify-between">
              <span
                className="text-[11px] font-medium uppercase tracking-wide"
                style={{
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                {translate('开启全屏时鼠标移动至最右侧显示评论区')}
              </span>
              <Switch
                checked={commentDockEdgeHover ?? true}
                onChange={(e) => onCommentDockEdgeHoverChange(e.target.checked)}
              />
            </div>
          )}
          <div className="mt-2 border-t border-[var(--md-sys-color-outline-variant)] pt-2">
            <CommentDockHotkeySetting
              value={commentDockHotkey ?? 'off'}
              onChange={onCommentDockHotkeyChange}
            />
          </div>
        </div>
      )}
    </>
  ) : (
    <div className="flex flex-col gap-2">
      <div
        className="text-xs font-semibold uppercase tracking-wide"
        style={{ color: 'var(--md-sys-color-on-surface)' }}
      >
        {translate('高级设置')}
      </div>
      {/* 渲染器开关：默认 libass，关掉回退 HTML 兼容层 */}
      <div className="flex items-center justify-between gap-3">
        <div
          className="text-xs"
          style={{ color: 'var(--md-sys-color-on-surface)' }}
        >
          {translate('兼容模式（HTML 渲染）')}
        </div>
        <Switch
          checked={compatMode}
          onChange={(e) =>
            onChangeSubtitleRendererPreference?.(
              e.target.checked ? 'compat' : 'libass'
            )
          }
        />
      </div>
      {subtitleLibassSupported === false && (
        <div
          className="text-[11px] leading-snug"
          style={{ color: 'var(--md-sys-color-error)' }}
        >
          {translate('当前环境不支持 libass，已回退到兼容模式')}
        </div>
      )}
      {/* 字号按画面高度百分比存，各端占画面比例一致 */}
      <Slider
        label={translate('字号')}
        size="sm"
        disabled={libassMode}
        className={libassMode ? 'opacity-50' : undefined}
        value={subtitleFontScale ?? SUBTITLE_FONT_SCALE_DEFAULT}
        min={SUBTITLE_FONT_SCALE_MIN}
        max={SUBTITLE_FONT_SCALE_MAX}
        step={0.5}
        valueFormatter={(v) => `${v}%`}
        onChange={(v) => onChangeSubtitleFontScale?.(v)}
      />
      <Slider
        label={translate('描边')}
        size="sm"
        disabled={libassMode}
        className={libassMode ? 'opacity-50' : undefined}
        value={subtitleStrokeWidth ?? 0}
        min={0}
        max={4}
        step={0.5}
        valueFormatter={(v) => (v > 0 ? `${v}px` : translate('无'))}
        onChange={(v) => onChangeSubtitleStrokeWidth?.(v)}
      />
      <Slider
        label={translate('阴影')}
        size="sm"
        disabled={libassMode}
        className={libassMode ? 'opacity-50' : undefined}
        value={subtitleShadowBlur ?? 4}
        min={0}
        max={12}
        step={1}
        valueFormatter={(v) => (v > 0 ? `${v}px` : translate('无'))}
        onChange={(v) => onChangeSubtitleShadowBlur?.(v)}
      />
      {libassMode && (
        <div
          className="text-[11px] leading-snug"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {translate('字号 / 描边 / 阴影仅兼容模式生效')}
        </div>
      )}
      <Slider
        label={translate('时间偏移')}
        size="sm"
        value={subtitleOffset ?? 0}
        min={-5}
        max={5}
        step={0.1}
        valueFormatter={(v) =>
          v > 0 ? `+${v.toFixed(1)}s` : `${v.toFixed(1)}s`
        }
        onChange={(v) => onChangeSubtitleOffset?.(v)}
      />
      <Slider
        label={translate('水平位移')}
        size="sm"
        value={subtitleShiftX ?? 0}
        min={-50}
        max={50}
        step={1}
        valueFormatter={(v) =>
          v > 0
            ? translate('右移{{v}}%', { v })
            : v < 0
              ? translate('左移{{value}}%', { value: -v })
              : translate('居中')
        }
        onChange={(v) => onChangeSubtitleShiftX?.(v)}
      />
      <Slider
        label={translate('垂直位移')}
        size="sm"
        value={subtitleShiftY ?? 0}
        min={-50}
        max={50}
        step={1}
        valueFormatter={(v) =>
          v > 0
            ? translate('下移{{v}}%', { v })
            : v < 0
              ? translate('上移{{value}}%', { value: -v })
              : translate('原始')
        }
        onChange={(v) => onChangeSubtitleShiftY?.(v)}
      />
      <div>
        <div
          className="mb-1 text-[11px] font-medium uppercase tracking-wide"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {translate('字体')}
        </div>
        <button
          type="button"
          onClick={() => {
            setAdvancedOpen(false)
            setFontPanelOpen((v) => !v)
          }}
          className="zen-input-glow flex w-full items-center justify-between gap-2 rounded-[var(--md-sys-shape-corner)] border border-[var(--md-sys-color-outline)] bg-[var(--md-sys-color-surface-container-high)] px-2 py-1 text-xs text-[var(--md-sys-color-on-surface)] transition-all duration-200 hover:border-[var(--md-sys-color-primary)] hover:shadow-sm focus:border-[var(--md-sys-color-primary)] focus:outline-none"
        >
          <span
            className="truncate"
            style={{ fontFamily: subtitleFontFamily || undefined }}
          >
            {subtitleFontFamily
              ? subtitleFontFamily.replace(/["']/g, '').split(',')[0]?.trim() ||
                translate('自定义')
              : translate('默认')}
          </span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--md-sys-color-on-surface-variant)]" />
        </button>
      </div>
    </div>
  )

  /** 字体选择内容 */
  const fontContent = isDanmakuView ? (
    <FontPickerPanel
      value={
        danmakuStyle?.advanced.fontFamily === DANMAKU_DEFAULT_FONT
          ? ''
          : (danmakuStyle?.advanced.fontFamily ?? '')
      }
      onChange={(v) =>
        onDanmakuAdvancedChange?.({
          fontFamily: v || DANMAKU_DEFAULT_FONT,
        })
      }
    />
  ) : (
    <FontPickerPanel
      value={subtitleFontFamily ?? ''}
      onChange={(v) => onChangeSubtitleFontFamily?.(v)}
    />
  )

  /** 字幕目录浏览内容 */
  const browserContent =
    browseMovieId != null && onAddSubtitleContent ? (
      <SubtitleBrowser
        movieId={browseMovieId}
        onSelect={(content, filename, format) => {
          onAddSubtitleContent(content, filename, format)
        }}
      />
    ) : null

  // 移动端：全屏二级设置页，避开播放器容器的裁剪与侧滑面板溢出
  if (useSheet) {
    return createPortal(
      <div
        data-portal-menu
        className="fixed inset-0 z-[200] flex flex-col bg-[var(--md-sys-color-surface)]"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div
          className="flex shrink-0 items-center gap-1 border-b px-1.5 py-1.5"
          style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
        >
          <button
            type="button"
            aria-label={translate('返回')}
            onClick={() => onClose?.()}
            className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--md-sys-color-on-surface)] transition-colors active:bg-[var(--md-sys-color-surface-container-highest)]"
          >
            <ArrowLeft size={19} />
          </button>
          <div className="flex-1 text-sm font-semibold text-[var(--md-sys-color-on-surface)]">
            {translate('设置')}
          </div>
          <button
            type="button"
            onClick={() => onClose?.()}
            className="h-9 shrink-0 rounded-full px-3 text-sm font-semibold text-[var(--md-sys-color-primary)] transition-colors active:bg-[var(--md-sys-color-surface-container-highest)]"
          >
            {translate('完成')}
          </button>
        </div>
        <div
          className="flex-1 overflow-y-auto overscroll-contain px-3 pt-3"
          style={{ paddingBottom: 'calc(24px + env(safe-area-inset-bottom))' }}
        >
          {renderTabs(true)}
          {mainContent}
          {showAdvancedPanel && (
            <section
              className="mt-3 rounded-xl border p-2.5"
              style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            >
              {advancedContent}
            </section>
          )}
          {showFontPanel && (
            <section
              className="mt-3 rounded-xl border p-2.5"
              style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            >
              {fontContent}
            </section>
          )}
          {showBrowserPanel && (
            <section
              className="mt-3 rounded-xl border p-2.5"
              style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            >
              {browserContent}
            </section>
          )}
        </div>
      </div>,
      sheetHost ?? document.body
    )
  }

  return (
    <div className="absolute bottom-full right-2 z-[200] mb-1">
      {/* 延伸面板：高级设置，absolute 定位不影响主面板
          弹幕与字幕各自的内容复用同一个展开状态，stretchHeight 时内部滚动 */}
      <AnimatedSidePanel
        open={showAdvancedPanel}
        width={SIDE_PANEL_WIDTH}
        gap={PANEL_GAP}
        mainPanelWidth={MAIN_PANEL_WIDTH}
        stretchHeight
      >
        {advancedContent}
      </AnimatedSidePanel>

      {/* 延伸面板：字体选择，字幕与弹幕 Tab 各自的内容 */}
      <AnimatedSidePanel
        open={showFontPanel}
        width={FONT_PANEL_WIDTH}
        gap={PANEL_GAP}
        mainPanelWidth={MAIN_PANEL_WIDTH}
        maxHeight={280}
      >
        {fontContent}
      </AnimatedSidePanel>

      {/* 延伸面板：字幕目录浏览 */}
      <AnimatedSidePanel
        open={showBrowserPanel}
        width={BROWSER_PANEL_WIDTH}
        gap={PANEL_GAP}
        mainPanelWidth={MAIN_PANEL_WIDTH}
        maxHeight={300}
      >
        {browserContent}
      </AnimatedSidePanel>

      {/* 主面板位置固定，不受副面板展开收起影响 */}
      <div
        className="glass-strong relative overflow-y-auto rounded-xl border border-[var(--glass-border)] p-2.5 shadow-lg"
        style={{
          width: MAIN_PANEL_WIDTH,
          maxHeight: 420,
          boxShadow:
            '0 8px 24px -8px color-mix(in srgb, var(--md-sys-color-shadow) 40%, transparent)',
        }}
      >
        {renderTabs(false)}
        {mainContent}
      </div>
    </div>
  )
}

/** 双击控制键热键选项：关闭与三个修饰键 */
const COMMENT_DOCK_HOTKEY_OPTIONS: {
  key: CommentDockHotkey
  label: string
}[] = [
  { key: 'off', label: '关闭' },
  { key: 'ctrl', label: 'Ctrl' },
  { key: 'alt', label: 'Alt' },
  { key: 'shift', label: 'Shift' },
]

/**
 * 「双击打开评论区」设置项，选中控制键后全屏播放时双击该键展开或收起右侧评论区
 */
function CommentDockHotkeySetting({
  value,
  onChange,
}: {
  value: CommentDockHotkey
  onChange: (key: CommentDockHotkey) => void
}) {
  return (
    <div>
      <div
        className="mb-1 text-[11px] font-medium uppercase tracking-wide"
        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
      >
        {translate('双击打开评论区')}
      </div>
      <div className="grid grid-cols-4 gap-1">
        {COMMENT_DOCK_HOTKEY_OPTIONS.map(({ key, label }) => {
          const active = value === key
          return (
            <button
              key={key}
              type="button"
              onClick={() => onChange(key)}
              title={
                key === 'off'
                  ? translate('关闭双击快捷键')
                  : translate('全屏播放时双击 {{label}} 开/关右侧评论区', {
                      label,
                    })
              }
              className={cn(
                'rounded-md border py-1 text-xs font-medium transition-all',
                'hover:-translate-y-px hover:shadow-sm active:translate-y-0 active:brightness-95',
                active
                  ? 'border-transparent bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)] shadow-sm'
                  : 'border-[var(--md-sys-color-outline)] bg-[var(--glass-bg)] text-[var(--md-sys-color-on-surface)]'
              )}
            >
              {label}
            </button>
          )
        })}
      </div>
    </div>
  )
}
