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
import { createPortal } from 'react-dom'
import { ArrowLeft, PanelRight, PanelRightClose, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Title } from '@/components/ui/Typography'
import { Spinner } from '@/components/ui/Spinner'
import { SegmentedToggle } from '@/components/ui/SegmentedToggle'
import { useRoomStore, type RoomMode } from '@/store/roomStore'
import { useRoomExitGuard } from '@/hooks/useRoomExitGuard'
import { useIsMobile } from '@/hooks/useMediaQuery'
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
  /** 每条共享连接的统计，共享状态侧栏逐条展示 */
  edges?: ShareEdgeStats[]
  /** 发送端采集帧率（无观众时也有值） */
  captureFps?: number | null
  /** 共享角色：发送端 / 接收端 */
  sharingRole?: 'sender' | 'receiver'
  /** 共享模式标签，默认服务器中转 */
  sharingMode?: SharingMode
  /** P2P 连接日志（观众侧）：候选、STUN 可达性、打洞结果 */
  connectionLog?: ConnectionLogEntry[]
  /** 清空连接日志 */
  onClearConnectionLog?: () => void
  /** 显式覆盖共享状态；缺省时按 mode === 'screen-share' && store.isSharing 判断 */
  sharingActive?: boolean
  /** CSS 模拟的网页全屏状态，用于隐藏底部卡片等页面元素 */
  webFullscreen?: boolean
  /** 模式切换回调；一起听时滑块在音乐顶导航 */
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

/** 顶部模式切换栏：房主显示三模式滑块，观众只显示当前模式标签 */
/** 模式滑块选项：模块级常量，避免每次渲染重建 */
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
  // guardNavigate 在房间内只弹确认框并导航离开，保留 activeRoomId 供「回到房间」入口
  // 进入/创建新房间时才真正释放旧房间（见 RoomPage）
  const defaultBack = () => guardNavigate('/')
  const handleBack = onBack ?? defaultBack
  // 移动端默认收起侧栏，给视频留出更多空间；桌面端默认展开
  const [isRightPanelOpen, setIsRightPanelOpen] = useState(() => {
    if (typeof window === 'undefined') return true
    return window.innerWidth >= 768
  })
  const toggleRightPanel = () => setIsRightPanelOpen((open) => !open)
  // 移动端抽屉要铺满视口，必须 portal 到 body：卡片带 glass 的 transform，
  // 会给 fixed 子元素造包含块，面板会被压成「卡片高度」的一小块
  const isMobileLayout = useIsMobile()

  // 原生全屏时侧栏悬浮覆盖，非全屏时为固定侧边栏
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
  // 一起听模式隐藏整个右侧面板与展开按钮
  const hideRightPanel = roomMode === 'listen-together'
  const storeIsSharing = useRoomStore((state) => state.isSharing)

  const isSharing =
    sharingActive ?? (roomMode === 'screen-share' && storeIsSharing)

  // 播放器容器用固定高度，避免侧栏内容撑开改变播放器高度

  // 共享时侧栏显示「共享情况」，评论区移到下方 controls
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

  // 共享时评论区追加到下方 controls 合并渲染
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

  // 切换中显示加载占位，否则渲染 mainContent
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

  // 模式切换栏渲染于顶栏中段（一起看/投屏）
  // 一起听时由调用方经 MusicAppShell.topNavExtra 注入音乐顶导航，此处不渲染
  const modeSwitchBar = (
    <RoomModeSwitchBar
      isHost={isHost}
      onSwitch={onSwitchMode}
      isSwitching={isModeSwitching}
    />
  )

  // 桌面端固定 320px 侧栏，与视频等高；移动端全宽抽屉覆盖视频
  // 动画由父容器 translateX 与占位区 width 完成，不对 panel 做 width/scale
  // 原生全屏为悬浮卡片；一起听模式不渲染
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

  // 展开 Fragment 收集真实子节点，controls 传 Fragment 时仍能拆成独立卡片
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

  // 调用方未提供标签时按索引生成
  const mobileCardLabels = controlLabels?.length
    ? controlLabels.slice(0, controlChildren.length)
    : controlChildren.map((_, i) => t('卡片 {{value}}', { value: i + 1 }))

  const mobileCardsScrollRef = useRef<HTMLDivElement>(null)
  const [activeControlIndex, setActiveControlIndex] = useState(0)

  // 手动 memoization 已优化，React Compiler 规则不适用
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
      {/* 返回、模式切换与右侧操作同行，避免 absolute 重叠 */}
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

        {/* 顶部模式切换栏：当前模式高亮
            一起听时移至音乐顶导航，此处隐藏 */}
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
          {/* 视频容器不加圆角裁剪：border-radius + clip 会让 Chrome 把 <video>
              放进离屏裁剪层，不再是独立视频层，NVIDIA RTX VSR / HDR
              等视频后处理会跳过（YouTube 播放器同款问题）
              播放器铺满黑底，直角与圆角视觉差异很小 */}
          <div className="relative aspect-[4/3] w-full overflow-hidden bg-black md:aspect-video">
            {renderMainContent()}
            {isNativeFullscreen && !webFullscreen && rightPanelNode}
          </div>
        </div>
        {/* 桌面端右侧占位区：宽度动画与侧栏的 translateX 同步（同 300ms 同缓动），
            开合时播放器跟着收放，而不是被滑入的面板盖住一块。
            移动端由 portal 抽屉覆盖播放器，不需要占位（md:block 兜住）。 */}
        {!isNativeFullscreen && !webFullscreen && !hideRightPanel && (
          <div
            className={cn(
              'hidden flex-shrink-0 overflow-hidden transition-all duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] md:block',
              isRightPanelOpen ? 'w-[320px]' : 'w-0'
            )}
            aria-hidden="true"
          />
        )}
        {/* 移动端抽屉：portal 到 body 才能铺满视口。
            卡片带 glass 的 transform 会给 fixed 子元素造包含块，
            留在卡片里只能铺成「卡片高度」的一小块；portal 后
            85vw 留出左侧遮罩，点空白或「收起」都能退出。 */}
        {isMobileLayout &&
          !isNativeFullscreen &&
          !webFullscreen &&
          !hideRightPanel &&
          typeof document !== 'undefined' &&
          createPortal(
            <>
              {isRightPanelOpen && (
                <div
                  className="fixed inset-0 z-[64] bg-black/50"
                  aria-hidden="true"
                  onClick={() => setIsRightPanelOpen(false)}
                />
              )}
              <div
                className={cn(
                  'fixed inset-y-0 right-0 z-[65] flex w-[85vw] max-w-[340px] flex-col overflow-hidden rounded-l-2xl shadow-[-8px_0_32px_-8px_rgba(0,0,0,0.45)] transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]',
                  isRightPanelOpen
                    ? 'translate-x-0'
                    : 'pointer-events-none translate-x-full'
                )}
                style={{ willChange: 'transform' }}
              >
                {/* 抽屉自带的收起入口：展开按钮被面板盖住，
                    没有它用户在手机上只能刷新页面才能退出评论区 */}
                <div
                  className="flex h-10 shrink-0 items-center justify-end border-b px-2"
                  style={{
                    borderColor: 'var(--md-sys-color-outline-variant)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setIsRightPanelOpen(false)}
                    aria-label={t('收起侧栏')}
                    className="glass flex items-center gap-1 rounded-lg border px-2 py-1 text-xs transition-colors"
                    style={{
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    {t('收起')}
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="min-h-0 flex-1 overflow-hidden">
                  {rightPanelNode}
                </div>
              </div>
            </>,
            document.body
          )}
        {/* 桌面端：卡片内的固定宽度侧边栏，宽度动画与占位区同步 */}
        {!isMobileLayout &&
          !isNativeFullscreen &&
          !webFullscreen &&
          !hideRightPanel && (
            <div
              className={cn(
                // z-index 层级：播放器列 40-80 / 全屏 100 / Live2D 宿主 60-110 /
                // 本面板 65（低于展开的语音弹窗 70，不能盖住语音设置）/
                // CommentListSheet 140 / 弹出菜单统一 150（UserMenu、ThemeMenu、
                // Dropdown、右键菜单、数据面板）/ 顶部通知 300 / 模态弹窗 999。
                // 面板必须低于弹出菜单：右上角「个人中心」下拉与面板区域重叠，
                // 原来 50 的下拉曾被本面板盖住。
                'pointer-events-none fixed inset-y-0 right-0 z-[65] w-full overflow-hidden transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] md:absolute md:w-[320px]',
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
        {/* 网页全屏仍用 Card，避免容器类型切换导致 WatchTogetherPanel
          重新挂载、ArtPlayer 重建而重载视频；用 !important 覆盖 glass 样式
          让内部 fixed 的 .zart-stage 相对 viewport 铺满窗口 */}
        <Card
          disableAnimation={webFullscreen}
          className={cn(
            // zart-stage-host 见 art-overrides.css；backdrop-filter 会让子树
            // 进入离屏合成层，视频不再独立输出，RTX VSR 失效
            // 卡片本身是黑底舞台，模糊背景看不到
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
                // 共享时评论区单独在下方时限制高度
                return (
                  <div
                    className={isSharing ? 'h-[360px] md:h-[500px]' : 'h-full'}
                  >
                    {controlChildren[0]}
                  </div>
                )
              }
              // 控制卡片固定等高 340px，内部各自滚动
              // 桌面端三列平铺；移动端横向滚动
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
                  {/* 桌面端按卡片数量动态列数，避免少量卡片宽度过小
                    1 张占满，2 张两列，3 张及以上三列
                    高度随容器放大（clamp 自适应，上限 420px） */}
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
