import {
  type ReactNode,
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { ArrowLeft, PanelRight, PanelRightClose } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Title } from '@/components/ui/Typography'
import { Spinner } from '@/components/ui/Spinner'
import { SegmentedToggle } from '@/components/ui/SegmentedToggle'
import { useRoomStore, type RoomMode } from '@/store/roomStore'
import { useRoomExitGuard } from '@/hooks/useRoomExitGuard'
import { SharingStatusPanel } from '@/modules/room/components/SharingStatusPanel'
import type { ConnectionLogEntry } from '@/modules/piik-share/connection-log'
import {
  getFullscreenElement,
  onFullscreenChange,
} from '@/lib/fullscreen-utils'
import type { SharingMode } from '@/modules/screen-sharing/hooks/useConnectionStats'
import type { ShareEdgeStats } from '@/modules/screen-sharing/core/edge-stats'
import { MODE_LABELS, MODE_ORDER } from './useRoomModeSwitch'
import { t } from '@/i18n'

interface RoomLayoutProps {
  /** 是否房主：房主可切换模式，观众只显示当前模式标签 */
  isHost: boolean
  title?: string
  onBack?: () => void
  headerActions?: ReactNode
  /** 当前模式对应的主区域内容（watch-together / screen-share） */
  mainContent: ReactNode
  controls?: ReactNode
  /** 非共享状态下右侧面板内容（影片列表、观看影片控件等） */
  rightPanel: ReactNode
  /** 控制卡片在移动端横向滚动时的标签，按 controls 子节点顺序提供 */
  controlLabels?: string[]
  /**
   * 每条共享连接（边）的统计。
   * 共享状态下侧栏的「共享情况」面板直接消费；多观众时逐条列出。
   */
  edges?: ShareEdgeStats[]
  /** 采集实测帧率（发送端，来自 WebrtcSharePage 帧率计；无观众时也有值） */
  captureFps?: number | null
  /** 共享角色：发送端 / 接收端 */
  sharingRole?: 'sender' | 'receiver'
  /** 共享模式标签，默认服务器中转 */
  sharingMode?: SharingMode
  /** P2P 连接日志（观众侧）：候选、STUN 可达性、打洞结果。 */
  connectionLog?: ConnectionLogEntry[]
  /** 清空连接日志。 */
  onClearConnectionLog?: () => void
  /**
   * 显式覆盖共享状态判断。
   * 未提供时，自动判断为 `mode === 'screen-share' && store.isSharing`。
   */
  sharingActive?: boolean
  /**
   * CSS 模拟的网页全屏状态（由播放器组件如 WatchTogetherPanel 提升）。
   * 用于在网页全屏时隐藏底部卡片等页面元素。
   */
  webFullscreen?: boolean
  /** 模式切换回调（页面级 useRoomModeSwitch 提供）：
   *  一起看/投屏时顶栏滑块触发；一起听时滑块已移至音乐顶导航 */
  onSwitchMode?: (mode: RoomMode) => void
  /** 模式切换进行中（页面级 hook 状态）：主区域加载占位 + 滑块禁用 */
  isModeSwitching?: boolean
}

interface RoomModeSwitchBarProps {
  isHost: boolean
  /** 切换回调（观众只显示标签，无交互，可缺省） */
  onSwitch?: (mode: RoomMode) => void
  /** 切换进行中：滑块禁用 */
  isSwitching?: boolean
}

/**
 * 顶部模式切换栏：房主显示三模式滑块（当前模式高亮），观众只显示当前模式标签。
 * 一起看/投屏时渲染于 RoomLayout 顶栏；一起听时注入音乐顶导航
 * （MusicTopNav 的 modeSwitchSlot，位于账户按钮左侧）。
 */
/** 模式滑块的选项：模块级常量，避免每次渲染都造一个新数组。 */
const MODE_OPTIONS = MODE_ORDER.map((mode) => ({
  value: mode,
  label: MODE_LABELS[mode],
}))

export function RoomModeSwitchBar({
  isHost,
  onSwitch,
  isSwitching = false,
}: RoomModeSwitchBarProps) {
  const roomMode = useRoomStore((state) => state.mode)
  if (isHost) {
    return (
      <SegmentedToggle
        options={MODE_OPTIONS}
        value={roomMode}
        onChange={(value) => onSwitch?.(value as RoomMode)}
        disabled={isSwitching}
        className="[&_button]:px-2.5 [&_button]:py-1 md:[&_button]:px-4 md:[&_button]:py-1.5"
      />
    )
  }
  return (
    <div
      className="glass-strong rounded-full border border-[var(--md-sys-color-outline)] px-4 py-1.5 text-xs font-medium shadow-lg ring-1 ring-[var(--md-sys-color-outline-variant)]/40"
      style={{
        backgroundColor: 'var(--md-sys-color-primary)',
        color: 'var(--md-sys-color-on-primary)',
      }}
    >
      {t(MODE_LABELS[roomMode])}
    </div>
  )
}

export function RoomLayout({
  isHost,
  title,
  onBack,
  headerActions,
  mainContent,
  controls,
  rightPanel,
  controlLabels,
  edges = [],
  captureFps = null,
  sharingRole = 'sender',
  sharingMode = 'direct',
  connectionLog,
  onClearConnectionLog,
  sharingActive,
  webFullscreen = false,
  onSwitchMode,
  isModeSwitching = false,
}: RoomLayoutProps) {
  const { guardNavigate, confirmModal: exitGuardModal } = useRoomExitGuard()
  // defaultBack 由 guardNavigate 统一处理：
  // 在房间内时弹出确认对话框，确认后仅导航离开——房间保持运行，
  // activeRoomId 保留，右上角显示「回到房间」入口；
  // 进入/创建新房间时才真正释放旧房间（见 RoomPage 挂载逻辑）。
  const defaultBack = () => guardNavigate('/')
  const handleBack = onBack ?? defaultBack
  // 移动端默认收起侧栏，给视频留出更多空间；桌面端默认展开
  const [isRightPanelOpen, setIsRightPanelOpen] = useState(() => {
    if (typeof window === 'undefined') return true
    return window.innerWidth >= 768
  })
  const toggleRightPanel = () => setIsRightPanelOpen((open) => !open)

  // 检测浏览器原生全屏状态：原生全屏时右侧面板采用悬浮覆盖，非全屏时为固定侧边栏
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false)
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsNativeFullscreen(Boolean(getFullscreenElement()))
    }
    const dispose = onFullscreenChange(handleFullscreenChange)
    handleFullscreenChange()
    return dispose
  }, [])

  const roomMode = useRoomStore((state) => state.mode)
  // 一起听模式：无评论区/弹幕轨道/实时弹幕——整个右侧面板与展开按钮
  // 一并隐藏（房主/观众两侧共用本布局，一处生效）
  const hideRightPanel = roomMode === 'listen-together'
  const storeIsSharing = useRoomStore((state) => state.isSharing)

  const isSharing =
    sharingActive ?? (roomMode === 'screen-share' && storeIsSharing)

  // 播放器容器使用固定高度（calc(100vh - 220px)），不使用 aspect-video，
  // 避免右侧面板内容撑开导致播放器高度变化。

  // 共享状态下：侧栏显示「共享情况」面板，评论区（rightPanel）移动到下方 controls 区域
  const effectiveRightPanel = isSharing ? (
    <SharingStatusPanel
      edges={edges}
      captureFps={captureFps}
      mode={sharingRole}
      sharingMode={sharingMode}
      connectionLog={connectionLog}
      onClearLog={onClearConnectionLog}
    />
  ) : (
    rightPanel
  )

  // 共享状态下：将评论区（rightPanel）追加到下方 controls 区域与原 controls 合并渲染
  const effectiveControls = isSharing ? (
    controls ? (
      <>
        {controls}
        {rightPanel}
      </>
    ) : (
      rightPanel
    )
  ) : (
    controls
  )

  // 根据当前模式渲染主区域：切换中显示加载占位，否则渲染调用方传入的 mainContent
  const renderMainContent = () => {
    if (isModeSwitching) {
      return (
        <div className="flex h-full w-full items-center justify-center">
          <Spinner tip={t('正在切换模式...')} size={32} />
        </div>
      )
    }

    return mainContent
  }

  // 顶部模式切换栏：渲染于顶栏中段（一起看/投屏）。
  // 一起听模式滑块移至音乐顶导航（MusicTopNav 的 modeSwitchSlot），
  // 由调用方经 MusicAppShell 的 topNavExtra 注入，此处不再渲染。
  const modeSwitchBar = (
    <RoomModeSwitchBar
      isHost={isHost}
      onSwitch={onSwitchMode}
      isSwitching={isModeSwitching}
    />
  )

  // 右侧评论/弹幕面板：
  // - 桌面端：固定宽度侧边栏（320px），独立卡片式设计（圆角 + 边框 + 阴影）。
  //   高度通过外层 absolute 容器 h-full 与左侧视频严格等高；动画由父容器
  //   的 translateX 与占位区 width 共同完成，避免直接对 panel 做 width/scale。
  // - 移动端：从右侧滑入的全宽抽屉，覆盖在视频区域上方，避免 320px 超出窄屏。
  // - 原生全屏：悬浮卡片从右侧滑入，带圆角和强阴影。
  // - 一起听模式：不渲染（hideRightPanel）。
  const rightPanelNode = hideRightPanel ? null : (
    <div
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden',
        isNativeFullscreen
          ? 'glass-strong absolute inset-y-0 right-0 z-20 w-[85%] max-w-[340px] rounded-l-2xl border-l transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]'
          : 'glass-card h-full w-full rounded-none rounded-l-2xl md:rounded-xl bg-[color-mix(in_srgb,var(--md-sys-color-surface)_96%,transparent)] shadow-[-4px_0_24px_-4px_rgba(0,0,0,0.25)] md:bg-transparent md:shadow-none',
        isNativeFullscreen && !isRightPanelOpen && 'translate-x-full'
      )}
      style={{
        boxShadow: isNativeFullscreen
          ? '0 8px 32px -4px rgba(0, 0, 0, 0.3)'
          : '0 4px 24px -6px color-mix(in srgb, var(--md-sys-color-shadow) 22%, transparent), 0 0 0 1px color-mix(in srgb, var(--md-sys-color-outline-variant) 50%, transparent)',
        backfaceVisibility: 'hidden',
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {effectiveRightPanel}
      </div>
    </div>
  )

  // 展开 Fragment，收集真实子节点，确保 controls 传入 Fragment 时仍能分成独立卡片
  function flattenChildren(node: ReactNode): ReactNode[] {
    return Children.toArray(node).flatMap((child) => {
      if (isValidElement(child) && child.type === Fragment) {
        return flattenChildren(child.props.children)
      }
      return [child]
    })
  }

  const controlChildren = effectiveControls
    ? flattenChildren(effectiveControls)
    : []

  // 移动端控制卡片的标签：调用方未提供时按索引生成默认文本
  const mobileCardLabels = controlLabels?.length
    ? controlLabels.slice(0, controlChildren.length)
    : controlChildren.map((_, i) => t('卡片 {{value}}', { value: i + 1 }))

  // 移动端控制卡片横向滚动的当前索引与滚动处理
  const mobileCardsScrollRef = useRef<HTMLDivElement>(null)
  const [activeControlIndex, setActiveControlIndex] = useState(0)

  // React Compiler 无法保留现有手动 memoization，此处依赖已手动优化。
  /* eslint-disable react-hooks/preserve-manual-memoization */
  const handleMobileCardsScroll = useCallback(() => {
    const el = mobileCardsScrollRef.current
    if (!el) return
    const card = el.firstElementChild as HTMLElement | null
    if (!card) return
    const cardWidth = card.offsetWidth
    // gap-3 = 0.75rem = 12px
    const gap = 12
    const index = Math.round(el.scrollLeft / (cardWidth + gap))
    setActiveControlIndex(
      Math.min(controlChildren.length - 1, Math.max(0, index))
    )
  }, [controlChildren.length])

  const scrollToMobileCard = useCallback((index: number) => {
    const el = mobileCardsScrollRef.current
    if (!el) return
    const card = el.children[index] as HTMLElement | undefined
    if (card) {
      card.scrollIntoView({
        behavior: 'smooth',
        inline: 'start',
        block: 'nearest',
      })
    }
  }, [])
  /* eslint-enable react-hooks/preserve-manual-memoization */

  const roomContent = (
    <>
      {/* 顶部工具栏：返回、模式切换、右侧操作在同一行，避免 absolute 重叠 */}
      <div className="z-30 flex flex-none items-center justify-between gap-2 px-2 pt-3 pb-2 md:px-4 md:pt-4">
        <Button
          variant="ghost"
          size="sm"
          disableAnimation
          icon={<ArrowLeft className="h-4 w-4" />}
          onClick={handleBack}
          className="glass flex-shrink-0 border px-3"
          style={{
            borderColor: 'var(--md-sys-color-outline-variant)',
            color: 'var(--md-sys-color-on-surface)',
          }}
        >
          {t('返回')}
        </Button>

        {/* 顶部模式切换栏（玻璃拟态 + Monet 主题变量，当前模式高亮）：
            一起听模式下移至音乐顶导航，此处隐藏（返回按钮独占左，右侧操作收尾） */}
        {!hideRightPanel && (
          <div className="flex flex-1 justify-center px-2">{modeSwitchBar}</div>
        )}

        <div className="flex flex-shrink-0 items-center gap-2">
          {!hideRightPanel && (
            <button
              onClick={toggleRightPanel}
              aria-label={isRightPanelOpen ? t('收起侧栏') : t('展开侧栏')}
              aria-expanded={isRightPanelOpen}
              title={isRightPanelOpen ? t('收起侧栏') : t('展开侧栏')}
              className="glass hidden h-9 w-9 items-center justify-center rounded-lg border transition-all duration-200 hover:scale-105 active:scale-95 md:flex"
              style={{
                borderColor: 'var(--md-sys-color-outline-variant)',
                color: isRightPanelOpen
                  ? 'var(--md-sys-color-primary)'
                  : 'var(--md-sys-color-on-surface-variant)',
              }}
            >
              {isRightPanelOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRight className="h-4 w-4" />
              )}
            </button>
          )}
          {headerActions}
        </div>
      </div>

      {title && (
        <Title level={3} className="pt-2 text-center">
          {title}
        </Title>
      )}

      <div
        className={cn(
          'relative mt-4 flex min-h-0 flex-none gap-3 overflow-hidden',
          isNativeFullscreen
            ? ''
            : 'max-h-[calc(100vh-150px)] md:max-h-[calc(100vh-220px)]'
        )}
      >
        {/* 左侧播放器：决定整个容器高度，flex-1 随侧栏开闭平滑改变宽度 */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* 不要给视频容器加 rounded / 圆角裁剪：border-radius + clip 会让
              Chrome 把 <video> 画进离屏裁剪层，不再是独立视频层，NVIDIA RTX
              VSR / HDR 等视频后处理会直接跳过（YouTube 播放器同款问题）。
              播放器本身铺满黑底，直角与圆角在视觉上几乎无差别。 */}
          <div className="relative aspect-[4/3] w-full overflow-hidden bg-black md:aspect-video">
            {renderMainContent()}
            {isNativeFullscreen && !webFullscreen && rightPanelNode}
          </div>
        </div>
        {/* 移动端抽屉背景遮罩：点击可关闭侧栏 */}
        {!isNativeFullscreen &&
          !webFullscreen &&
          !hideRightPanel &&
          isRightPanelOpen && (
            <div
              className="absolute inset-0 z-10 bg-black/50 md:hidden"
              aria-hidden="true"
              onClick={() => setIsRightPanelOpen(false)}
            />
          )}
        {/* 右侧占位区：仅桌面端显示，宽度动画与绝对定位面板同步滑动 */}
        {!isNativeFullscreen && !webFullscreen && !hideRightPanel && (
          <div
            className={cn(
              'hidden flex-shrink-0 overflow-hidden transition-all duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] md:block',
              isRightPanelOpen ? 'w-[320px]' : 'w-0'
            )}
            aria-hidden="true"
          />
        )}
        {/* 右侧面板：移动端为全宽抽屉覆盖在视频上方，桌面端为固定宽度侧边栏 */}
        {!isNativeFullscreen && !webFullscreen && !hideRightPanel && (
          <div
            className={cn(
              'pointer-events-none fixed inset-y-0 right-0 z-[9999] w-full overflow-hidden transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] md:absolute md:top-0 md:h-full md:w-[320px]',
              isRightPanelOpen ? 'translate-x-0' : 'translate-x-full'
            )}
            style={{ willChange: 'transform' }}
          >
            <div className="pointer-events-auto h-full w-full overflow-hidden">
              {rightPanelNode}
            </div>
          </div>
        )}
      </div>
    </>
  )

  return (
    <>
      <div
        className={cn(
          'room-glass-lift hide-scrollbar flex flex-col items-center overflow-y-auto px-2 py-3 md:px-4 md:py-6',
          webFullscreen
            ? 'fixed inset-0 z-[100] h-screen min-h-0 items-stretch p-0 overflow-hidden'
            : 'h-[calc(100vh-64px)]'
        )}
      >
        {/* 网页全屏时仍然使用 Card，避免容器类型切换导致 WatchTogetherPanel 重新挂载、
          ArtPlayer 重建而重新加载视频。通过 !important 覆盖 glass 样式，使内部 fixed
          定位的 .zart-stage 能相对于 viewport 铺满整个窗口。 */}
        <Card
          disableAnimation={webFullscreen}
          className={cn(
            // zart-stage-host：见 art-overrides.css。播放器卡片的
            // backdrop-filter 会让整棵子树进入离屏合成层，视频不再独立输出，
            // RTX VSR 直接失效；卡片本身就是黑底舞台，模糊背景也看不到。
            'zart-stage-host relative flex flex-none flex-col overflow-hidden min-h-0 bg-transparent',
            webFullscreen
              ? 'h-full w-full !rounded-none !border-0 !bg-black !p-0 !shadow-none !backdrop-filter-none'
              : 'w-full max-w-[1400px] p-3 md:p-6'
          )}
        >
          {roomContent}
        </Card>

        {effectiveControls && !webFullscreen && !isNativeFullscreen && (
          <div className="w-full max-w-[1400px] flex-none mt-2 md:mt-4">
            {(() => {
              if (controlChildren.length === 1) {
                // 共享状态下评论区单独在下方时限制高度，避免无限撑开
                return (
                  <div
                    className={isSharing ? 'h-[360px] md:h-[500px]' : 'h-full'}
                  >
                    {controlChildren[0]}
                  </div>
                )
              }
              // 三个控制卡片固定等高 340px，内部内容各自滚动。
              // 桌面端三列平铺；移动端改为横向滚动，避免纵向堆叠占用过多空间。
              return (
                <>
                  {/* 移动端：横向滚动卡片，顶部显示 Tab 标签便于切换 */}
                  <div className="flex flex-col gap-2 lg:hidden">
                    {controlChildren.length > 1 && (
                      <div className="flex items-center justify-between gap-1 px-1">
                        <div className="flex flex-1 items-center justify-center gap-1">
                          {mobileCardLabels.map((label, index) => (
                            <button
                              key={index}
                              type="button"
                              aria-label={t('切换到{{label}}', { label })}
                              onClick={() => scrollToMobileCard(index)}
                              className={cn(
                                'min-w-[4rem] rounded-full px-3 py-1.5 text-xs font-medium transition-all duration-200',
                                activeControlIndex === index
                                  ? 'bg-[var(--md-sys-color-primary)] text-[var(--md-sys-color-on-primary)] shadow-md'
                                  : 'text-[var(--md-sys-color-on-surface-variant)] hover:bg-[var(--md-sys-color-surface-container-highest)]'
                              )}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        {!hideRightPanel && (
                          <button
                            onClick={toggleRightPanel}
                            aria-label={
                              isRightPanelOpen ? t('收起侧栏') : t('展开侧栏')
                            }
                            aria-expanded={isRightPanelOpen}
                            title={
                              isRightPanelOpen ? t('收起侧栏') : t('展开侧栏')
                            }
                            className="glass flex h-8 w-8 items-center justify-center rounded-lg border transition-all duration-200 hover:scale-105 active:scale-95"
                            style={{
                              borderColor:
                                'var(--md-sys-color-outline-variant)',
                              color: isRightPanelOpen
                                ? 'var(--md-sys-color-primary)'
                                : 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            {isRightPanelOpen ? (
                              <PanelRightClose className="h-4 w-4" />
                            ) : (
                              <PanelRight className="h-4 w-4" />
                            )}
                          </button>
                        )}
                      </div>
                    )}
                    <div
                      ref={mobileCardsScrollRef}
                      className="flex h-[340px] snap-x snap-mandatory gap-3 overflow-x-auto pb-1 [-webkit-overflow-scrolling:touch]"
                      onScroll={handleMobileCardsScroll}
                    >
                      {controlChildren.map((child, index) => (
                        <div
                          key={index}
                          className="h-full w-[80vw] max-w-[320px] flex-shrink-0 snap-start"
                        >
                          {child}
                        </div>
                      ))}
                    </div>
                  </div>
                  {/* 桌面端：根据卡片数量动态列数，避免少量卡片时宽度过小。
                    1 张 → 单列占满；2 张 → 两列；3 张及以上 → 三列。
                    高度随容器放宽等比放大（clamp 视口自适应，上限 420px）。 */}
                  <div
                    className={cn(
                      'hidden h-[clamp(340px,42vh,420px)] gap-4 lg:grid',
                      controlChildren.length === 1 && 'lg:grid-cols-1',
                      controlChildren.length === 2 && 'lg:grid-cols-2',
                      controlChildren.length >= 3 && 'lg:grid-cols-3'
                    )}
                  >
                    {controlChildren.map((child, index) => (
                      <Fragment key={index}>{child}</Fragment>
                    ))}
                  </div>
                </>
              )
            })()}
          </div>
        )}
      </div>
      {/* 离开房间确认对话框（useRoomExitGuard 提供） */}
      {exitGuardModal}
    </>
  )
}
