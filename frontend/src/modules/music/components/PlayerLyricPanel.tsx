/** 歌词面板：当前行高亮与锚定跟随，手动滚动 1s 后恢复跟随；含间奏倒计时与空态 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { LyricLine } from '../utils/lrc'
import { formatLyricLineOffset } from '../utils/lyricLineOffset'
import { usePlaybackPosition } from '../hooks/usePlaybackPosition'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

/** 滚动同步容差（px）：目标差值小于该值不做动画 */
const SCROLL_SYNC_TOLERANCE_PX = 2
/** 自动滚动动画时长（ms） */
const AUTO_SCROLL_DURATION_MS = 580
/** 自动滚动缓动 */
const AUTO_SCROLL_EASING = 'cubic-bezier(0.4, 0, 0.12, 1)'
/** 当前行锚定位置：距容器顶部偏移（px） */
const FOLLOW_TOP_OFFSET_PX = 260
/** 锚定偏移的容器高度占比上限：矮容器按比例收缩，避免当前行贴底 */
const FOLLOW_TOP_OFFSET_RATIO = 0.42
/** 底部留白基线（px） */
const FOLLOW_BOTTOM_GUTTER_PX = 180
/** 可视边距（px）：行高超出容器时收缩锚定偏移，保证当前行露出 */
const FOLLOW_VISIBLE_GUTTER_PX = 24
/** 手动滚动空闲（ms）：无操作后恢复自动跟随 */
const MANUAL_SCROLL_IDLE_MS = 1000
/** 歌词行偏移菜单单次步长（秒） */
const LINE_OFFSET_STEP_SEC = 0.5
/** 间奏块收起预留（秒）：接近下一行时提前收起 */
const INTERLUDE_END_LEAD_SEC = 0.8
/** 偏移菜单尺寸（px），用于点击位置 clamp */
const OFFSET_MENU_WIDTH = 190
const OFFSET_MENU_HEIGHT = 170

export interface PlayerLyricPanelProps {
  lines: LyricLine[]
  activeIndex: number
  /** 空态模式：null=有歌词；'none'=无歌词（Lyric-Area 装饰）；'pure'=纯音乐占位行 */
  emptyMode: 'none' | 'pure' | null
  /** 首帧防闪烁，false 时内容隐藏 */
  revealed: boolean
  /** 是否显示翻译行（播放器内翻译开关） */
  showTranslation: boolean
  /** 是否显示原词行（播放器内原词开关；关闭时仅显示翻译/罗马音） */
  showOriginal?: boolean
  /** 是否显示罗马音行（播放器内罗马音开关） */
  showRoman?: boolean
  /** 原文字号（px，设置：歌词字体大小） */
  lyricSize?: number
  /** 翻译字号（px，设置：歌词翻译字体大小） */
  tlyricSize?: number
  /** 罗马音字号（px，设置：罗马歌词字体大小） */
  rlyricSize?: number
  /** 间奏倒计时阈值（秒，设置：歌词间奏等待时间） */
  interludeThresholdSec?: number
  /** 歌词模糊：非当前行 blur（当前行保持清晰；设置：开启歌词模糊） */
  lyricBlur?: boolean
  /** 歌词模糊浓度（非当前行模糊半径 px；设置：歌词模糊浓度） */
  lyricBlurPx?: number
  /** 当前行高亮遮罩不透明度（0-1，设置：歌词遮罩透明度） */
  lyricMaskOpacity?: number
  /** 当前行高亮遮罩模糊半径（px，设置：歌词遮罩模糊度） */
  lyricMaskBlur?: number
  /** 点击歌词行跳转进度（秒） */
  onSeek: (time: number) => void
  /** 歌词行右键更新本行偏移（deltaSec: >0 提前 / <0 延后）；提供本回调即启用右键菜单 */
  onUpdateLineOffset?: (line: LyricLine, deltaSec: number) => void
  /** 音质角标，右下角 */
  qualityLabel?: string
}

/** 估算行演唱结束时间（秒）：汉字 / 假名每字 1 单位、拉丁词 0.6 单位，每单位 0.32s，clamp 1.2~10s */
function estimateLineEndSec(line: LyricLine, nextTime: number): number {
  let units = 0
  for (const ch of line.text) {
    if (/[\u4e00-\u9fff\u3040-\u30ff]/.test(ch)) units += 1
  }
  const latinWords = line.text
    .replace(/[\u4e00-\u9fff\u3040-\u30ff]/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length
  units += latinWords * 0.6
  if (units <= 0) return Math.min(line.time + 1.2, nextTime)
  const est = Math.min(10, Math.max(1.2, units * 0.32))
  return Math.min(line.time + est, nextTime)
}

export function PlayerLyricPanel({
  lines,
  activeIndex,
  emptyMode,
  revealed,
  showTranslation,
  showOriginal = true,
  showRoman = true,
  lyricSize = 20,
  tlyricSize = 14,
  rlyricSize = 12,
  interludeThresholdSec = 13,
  lyricBlur = false,
  lyricBlurPx = 2.5,
  lyricMaskOpacity = 1,
  lyricMaskBlur = 0,
  onSeek,
  onUpdateLineOffset,
  qualityLabel,
}: PlayerLyricPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  /** 进行中的滚动补偿动画 */
  const scrollAnimRef = useRef<Animation | null>(null)
  /** 进行中动画的目标 scrollTop，2px 内不重启 */
  const scrollAnimTargetRef = useRef<number | null>(null)
  /** 动画令牌：onfinish / oncancel 只处理当前属主 */
  const scrollAnimTokenRef = useRef(0)
  /** 手动滚动模式：wheel 打断跟随，空闲后恢复 */
  const [manualMode, setManualMode] = useState(false)
  const manualModeRef = useRef(false)
  const manualTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** activeIndex 镜像，供 sync 读取且不进依赖 */
  const activeIndexRef = useRef(activeIndex)
  /** 顶部 / 底部动态留白，按行高与容器尺寸 clamp，保证当前行锚定与末行可滚动 */
  const [topSpacer, setTopSpacer] = useState(FOLLOW_TOP_OFFSET_PX)
  const [bottomSpacer, setBottomSpacer] = useState(FOLLOW_BOTTOM_GUTTER_PX)
  const [offsetMenu, setOffsetMenu] = useState<{
    x: number
    y: number
    line: LyricLine
  } | null>(null)
  /** 切歌时退出手动模式并关闭偏移菜单 */
  const [prevLines, setPrevLines] = useState(lines)
  if (prevLines !== lines) {
    setPrevLines(lines)
    setManualMode(false)
    if (offsetMenu != null) setOffsetMenu(null)
  }
  const offsetMenuRef = useRef<HTMLDivElement>(null)
  const showLineOffsetMenu = useCallback(
    (event: React.MouseEvent, line: LyricLine) => {
      if (!onUpdateLineOffset || line.lyricLineKey == null) return
      event.preventDefault()
      const x = Math.min(
        event.clientX,
        Math.max(8, window.innerWidth - OFFSET_MENU_WIDTH - 8)
      )
      const y = Math.min(
        event.clientY,
        Math.max(8, window.innerHeight - OFFSET_MENU_HEIGHT - 8)
      )
      setOffsetMenu({ x: Math.max(8, x), y: Math.max(8, y), line })
    },
    [onUpdateLineOffset]
  )
  useEffect(() => {
    if (!offsetMenu) return
    const handleMouseDown = (event: MouseEvent) => {
      if (offsetMenuRef.current?.contains(event.target as Node)) return
      setOffsetMenu(null)
    }
    document.addEventListener('mousedown', handleMouseDown)
    return () => document.removeEventListener('mousedown', handleMouseDown)
  }, [offsetMenu])
  const handleUpdateLineOffset = useCallback(
    (deltaSec: number) => {
      const target = offsetMenu?.line
      if (!onUpdateLineOffset || !target) return
      const current = target.lyricLineOffsetSec ?? 0
      if (deltaSec !== 0) {
        onUpdateLineOffset(target, deltaSec)
      } else {
        onUpdateLineOffset(target, -current)
      }
      setOffsetMenu(null)
    },
    [offsetMenu, onUpdateLineOffset]
  )

  /** 锚定偏移 clamp：行高超出可视区时收缩偏移，矮容器按高度比例收缩 */
  const getFollowTopOffset = useCallback(
    (container: HTMLElement, wrapperHeight: number): number => {
      const containerHeight = container.clientHeight
      const maxVisibleTop = Math.max(
        0,
        containerHeight - wrapperHeight - FOLLOW_VISIBLE_GUTTER_PX
      )
      const proportionalTop = Math.max(
        0,
        containerHeight * FOLLOW_TOP_OFFSET_RATIO - wrapperHeight / 2
      )
      return Math.min(FOLLOW_TOP_OFFSET_PX, proportionalTop, maxVisibleTop)
    },
    []
  )

  /** 更新顶部 / 底部动态 spacer */
  const updateSpacers = useCallback(
    (wrapperHeight = 0) => {
      const container = scrollRef.current
      if (!container) return
      const followTopOffset = getFollowTopOffset(container, wrapperHeight)
      setTopSpacer(followTopOffset)
      setBottomSpacer(
        Math.max(
          FOLLOW_BOTTOM_GUTTER_PX,
          container.clientHeight - followTopOffset - wrapperHeight
        )
      )
    },
    [getFollowTopOffset]
  )

  /**
   * 当前行目标 scrollTop：用 offsetTop 测量，不受 WAAPI transform 影响；
   * getBoundingClientRect 会被动画位移污染。同时更新动态 spacer
   */
  const getMetrics = useCallback(
    (index: number): { targetScrollTop: number } | null => {
      const container = scrollRef.current
      const content = contentRef.current
      if (!container || !content) return null
      const rows = content.querySelectorAll<HTMLElement>('[data-lyric-row]')
      const row = rows[index]
      if (!row) return null
      const wrapperHeight = row.offsetHeight
      const followTopOffset = getFollowTopOffset(container, wrapperHeight)
      updateSpacers(wrapperHeight)
      const maxScrollTop = Math.max(
        0,
        container.scrollHeight - container.clientHeight
      )
      return {
        targetScrollTop: Math.min(
          maxScrollTop,
          Math.max(0, row.offsetTop - followTopOffset)
        ),
      }
    },
    [getFollowTopOffset, updateSpacers]
  )

  /** 读取内容层当前 translateY（含动画插值）：优先 DOMMatrix，回退矩阵解析 */
  const getContentShiftY = useCallback((): number => {
    const content = contentRef.current
    if (!content) return 0
    const transform = getComputedStyle(content).transform
    if (!transform || transform === 'none') return 0
    try {
      if (typeof DOMMatrixReadOnly === 'function') {
        return new DOMMatrixReadOnly(transform).m42 || 0
      }
    } catch {
    }
    const m3d = transform.match(/^matrix3d\((.+)\)$/)
    if (m3d) {
      const v = m3d[1].split(',').map((s) => Number(s.trim()))
      return Number.isFinite(v[13]) ? v[13] : 0
    }
    const m = transform.match(/^matrix\((.+)\)$/)
    if (m) {
      const v = m[1].split(',').map((s) => Number(s.trim()))
      return Number.isFinite(v[5]) ? v[5] : 0
    }
    return 0
  }, [])

  /** 取消补偿动画；preserveVisualPosition 时把剩余位移固化进 scrollTop，避免跳变 */
  const cancelScrollAnim = useCallback(
    (preserveVisualPosition: boolean) => {
      const container = scrollRef.current
      const content = contentRef.current
      const prevAnim = scrollAnimRef.current
      if (!prevAnim) return
      if (preserveVisualPosition && container) {
        const shiftY = getContentShiftY()
        if (Math.abs(shiftY) > 0.1) {
          container.scrollTop = Math.max(0, container.scrollTop - shiftY)
        }
      }
      try {
        prevAnim.cancel()
      } catch {
      }
      if (content) content.style.transform = ''
      scrollAnimRef.current = null
      scrollAnimTargetRef.current = null
    },
    [getContentShiftY]
  )

  /**
   * 补偿式平滑滚动：scrollTop 瞬时到位，内容层反向位移 580ms 回落。
   * 2px 内同目标不重启，打断旧动画前固化位移，WAAPI 回调按令牌校验属主。
   * Firefox 动画首帧可能延迟生效，先同步写内联 transform 起点堵住空窗
   */
  const animateScrollTo = useCallback(
    (targetTop: number) => {
      const container = scrollRef.current
      const content = contentRef.current
      if (!container || !content) return

      const normalizedTargetTop = Math.max(0, Number(targetTop) || 0)
      if (
        scrollAnimRef.current !== null &&
        scrollAnimTargetRef.current !== null &&
        Math.abs(scrollAnimTargetRef.current - normalizedTargetTop) <=
          SCROLL_SYNC_TOLERANCE_PX
      ) {
        return
      }

      if (scrollAnimRef.current) {
        cancelScrollAnim(true)
      }

      const delta = normalizedTargetTop - container.scrollTop
      if (Math.abs(delta) <= SCROLL_SYNC_TOLERANCE_PX) {
        scrollAnimTargetRef.current = null
        container.scrollTop = normalizedTargetTop
        return
      }

      const animationToken = ++scrollAnimTokenRef.current
      scrollAnimTargetRef.current = normalizedTargetTop
      // Firefox 首帧先写补偿起点，保证同帧生效
      content.style.transform = `translate3d(0, ${delta}px, 0)`
      container.scrollTop = normalizedTargetTop

      try {
        const animation = content.animate(
          [
            { transform: `translate3d(0, ${delta}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          {
            duration: AUTO_SCROLL_DURATION_MS,
            easing: AUTO_SCROLL_EASING,
            fill: 'both',
          }
        )
        animation.onfinish = () => {
          if (animationToken !== scrollAnimTokenRef.current) return
          scrollAnimRef.current = null
          scrollAnimTargetRef.current = null
          // fill both 会盖住内联样式，结束后清除
          if (contentRef.current) contentRef.current.style.transform = ''
        }
        animation.oncancel = () => {
          if (animationToken !== scrollAnimTokenRef.current) return
          scrollAnimRef.current = null
          scrollAnimTargetRef.current = null
        }
        scrollAnimRef.current = animation
      } catch {
        // WAAPI 不可用时直接定位
        content.style.transform = ''
        scrollAnimRef.current = null
        scrollAnimTargetRef.current = null
      }
    },
    [cancelScrollAnim]
  )

  /** 滚动同步：smooth 走补偿动画，auto 直接定位；force 越过手动模式 */
  const syncLyricPosition = useCallback(
    ({ behavior = 'auto', force = false } = {}) => {
      const container = scrollRef.current
      if (!container) return
      if (!force && manualModeRef.current) return

      const targetIndex = activeIndexRef.current
      if (targetIndex < 0) {
        updateSpacers()
        if (force) {
          if (behavior === 'smooth') {
            animateScrollTo(0)
          } else {
            cancelScrollAnim(false)
            container.scrollTop = 0
          }
        }
        return
      }

      const metrics = getMetrics(targetIndex)
      if (!metrics) return

      if (
        Math.abs(container.scrollTop - metrics.targetScrollTop) <=
        SCROLL_SYNC_TOLERANCE_PX
      ) {
        if (force && behavior !== 'smooth') {
          cancelScrollAnim(false)
          container.scrollTop = metrics.targetScrollTop
        }
        return
      }

      if (behavior === 'smooth') {
        animateScrollTo(metrics.targetScrollTop)
      } else {
        cancelScrollAnim(false)
        container.scrollTop = metrics.targetScrollTop
      }
    },
    [updateSpacers, getMetrics, animateScrollTo, cancelScrollAnim]
  )

  // activeIndex 变化后在 paint 前启动跟随；手动模式由 ref 判定，不进依赖
  useLayoutEffect(() => {
    activeIndexRef.current = activeIndex
    syncLyricPosition({ behavior: 'smooth' })
  }, [activeIndex, syncLyricPosition])

  // 揭示后强制定位一次，避免首帧残留滚动位置
  useLayoutEffect(() => {
    if (!revealed) return
    syncLyricPosition({ behavior: 'auto', force: true })
  }, [revealed, syncLyricPosition])

  // 切歌时取消动画，面板处于隐藏态无需固位
  useEffect(() => {
    manualModeRef.current = false
    cancelScrollAnim(false)
  }, [lines, cancelScrollAnim])

  useEffect(() => {
    manualModeRef.current = manualMode
  }, [manualMode])

  // wheel 打断动画并进入手动模式，空闲 1s 后回到当前行
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    const handleWheel = () => {
      cancelScrollAnim(true)
      manualModeRef.current = true
      setManualMode(true)
      if (manualTimerRef.current) clearTimeout(manualTimerRef.current)
      manualTimerRef.current = setTimeout(() => {
        manualTimerRef.current = null
        manualModeRef.current = false
        setManualMode(false)
        syncLyricPosition({ behavior: 'smooth', force: true })
      }, MANUAL_SCROLL_IDLE_MS)
    }
    container.addEventListener('wheel', handleWheel, { passive: true })
    return () => {
      container.removeEventListener('wheel', handleWheel)
      if (manualTimerRef.current) clearTimeout(manualTimerRef.current)
    }
  }, [syncLyricPosition, cancelScrollAnim])

  // 容器尺寸变化后 rAF 防抖重新测量定位
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    let raf = 0
    const scheduleResync = () => {
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = 0
        syncLyricPosition({ behavior: 'auto', force: true })
      })
    }
    const observer = new ResizeObserver(scheduleResync)
    observer.observe(container)
    return () => {
      observer.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [syncLyricPosition])

  // 当前行结束到下一行间隔 ≥ 阈值时显示间奏倒计时，剩余 ≤ 0.8s 提前收起
  // 进度按 0.5s 粒度内部订阅，只重渲染本组件
  const positionSec = usePlaybackPosition(0.5)

  const interlude = useMemo(() => {
    const line = lines[activeIndex]
    const next = lines[activeIndex + 1]
    if (!line || !next) return null
    const end = estimateLineEndSec(line, next.time)
    const gap = next.time - end
    if (gap < interludeThresholdSec) return null
    const remaining = next.time - positionSec
    return {
      show: positionSec > end && remaining > INTERLUDE_END_LEAD_SEC,
      remaining: Math.max(1, Math.ceil(remaining)),
    }
  }, [lines, activeIndex, positionSec, interludeThresholdSec])

  const showNodata = emptyMode === 'none'

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        className="hide-scrollbar relative min-h-0 flex-1 overflow-y-auto"
        style={{
          visibility: revealed ? 'visible' : 'hidden',
          // Firefox 溢出锚定会补偿瞬移与 transform，导致跳动
          overflowAnchor: 'none',
        }}
      >
        
        {showNodata ? (
          <div className="relative h-full w-full">
            <div
              className="lyric-nodata-grow absolute bottom-[4%] left-[4%]"
              style={{
                // 两条线都写 to bottom right，细线才呈左下→右上方向
                background:
                  'linear-gradient(to bottom right, transparent calc(50% - 0.6px), var(--md-sys-color-on-surface), transparent calc(50% + 0.6px))',
              }}
              aria-hidden="true"
            />
            <div
              className="lyric-nodata-grow absolute right-[4%] top-[4%]"
              style={{
                background:
                  'linear-gradient(to bottom right, transparent calc(50% - 0.6px), var(--md-sys-color-on-surface), transparent calc(50% + 0.6px))',
              }}
              aria-hidden="true"
            />
            <span className="lyric-nodata-tip absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap text-[16px] font-bold tracking-wider">
              Lyric-Area
            </span>
          </div>
        ) : (
          <div ref={contentRef} className="lyric-content">
            
            <div
              className="lyric-spacer"
              style={{ height: topSpacer }}
              aria-hidden="true"
            />
            {/* 纯音乐占位行：time 0，不可点 */}
            {emptyMode === 'pure' && (
              <LyricRow
                line={{ time: 0, text: t('纯音乐，请欣赏') }}
                active
                untimed
                showTranslation={showTranslation}
                showOriginal={showOriginal}
                showRoman={showRoman}
                lyricSize={lyricSize}
                tlyricSize={tlyricSize}
                rlyricSize={rlyricSize}
                lyricBlur={lyricBlur}
                lyricBlurPx={lyricBlurPx}
                lyricMaskOpacity={lyricMaskOpacity}
                lyricMaskBlur={lyricMaskBlur}
                onSeek={onSeek}
                interlude={null}
                manualInactive={false}
              />
            )}
            {emptyMode === null &&
              lines.map((line, i) => {
                const active = i === activeIndex
                const lineInterlude =
                  active && interlude
                    ? {
                        show: interlude.show,
                        remaining: interlude.remaining,
                      }
                    : null
                return (
                  <LyricRow
                    key={`${line.time}-${i}`}
                    line={line}
                    active={active}
                    showTranslation={showTranslation}
                    showOriginal={showOriginal}
                    showRoman={showRoman}
                    lyricSize={lyricSize}
                    tlyricSize={tlyricSize}
                    rlyricSize={rlyricSize}
                    lyricBlur={lyricBlur}
                    lyricBlurPx={lyricBlurPx}
                    lyricMaskOpacity={lyricMaskOpacity}
                    lyricMaskBlur={lyricMaskBlur}
                    onSeek={onSeek}
                    onContextMenu={(e) => showLineOffsetMenu(e, line)}
                    interlude={lineInterlude}
                    manualInactive={manualMode}
                  />
                )
              })}
            
            <div
              className="lyric-spacer"
              style={{ height: bottomSpacer }}
              aria-hidden="true"
            />
          </div>
        )}
      </div>

      {/* 角标高于边框盒，max() 保底横屏矮窗口可读 */}
      {qualityLabel && (
        <span
          className="pointer-events-none absolute bottom-[max(2.4vh,16px)] right-[max(2.2vh,12px)] z-[6] text-[max(1.5vh,10px)] leading-none tracking-wide"
          style={{
            color: 'var(--md-sys-color-on-surface)',
            fontFamily: "'Bender-Bold', 'SourceHanSansCN-Bold', sans-serif",
          }}
        >
          {qualityLabel}
        </span>
      )}

      {/* 四角方框，右下角多一颗中心点；max() 保底矮窗口可见 */}
      {(
        [
          ['top-1 left-1', false],
          ['top-1 right-1', false],
          ['bottom-1 right-1', true],
          ['bottom-1 left-1', false],
        ] as const
      ).map(([posClass, withDot]) => (
        <span
          key={posClass}
          aria-hidden="true"
          className={`pointer-events-none absolute z-[5] h-[max(1.5vh,9px)] w-[max(1.5vh,9px)] ${posClass}`}
          style={{ border: '1px solid var(--md-sys-color-on-surface)' }}
        >
          {withDot && (
            <span
              className="absolute left-1/2 top-1/2 block h-[33%] w-[33%] -translate-x-1/2 -translate-y-1/2"
              style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
            />
          )}
        </span>
      ))}

      
      {offsetMenu && onUpdateLineOffset && (
        <div
          ref={offsetMenuRef}
          className="fixed z-50 select-none overflow-hidden"
          style={{
            left: offsetMenu.x,
            top: offsetMenu.y,
            width: OFFSET_MENU_WIDTH,
            backgroundColor: 'rgba(32, 32, 32, 0.96)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            boxShadow: '0 14px 34px rgba(0, 0, 0, 0.28)',
            backdropFilter: 'blur(14px)',
            color: '#fff',
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-1 right-2 text-[34px] font-bold tracking-normal"
            style={{ color: 'rgba(255, 255, 255, 0.035)' }}
          >
            OFFSET
          </span>
          <div className="flex items-baseline justify-between px-3 pt-3">
            <span className="text-[12px] font-bold">{t('歌词偏移')}</span>
            <span className="text-[10px] font-bold tracking-widest opacity-40">
              OFFSET
            </span>
          </div>
          <div className="px-3 pb-2 pt-1 text-[11px] opacity-80">
            {formatLyricLineOffset(offsetMenu.line.lyricLineOffsetSec ?? 0)}
          </div>
          <div className="flex flex-col pb-2">
            <button
              type="button"
              className="flex items-baseline justify-between px-3 py-1.5 text-[12px] font-bold transition-colors hover:bg-[rgba(255,255,255,0.08)]"
              onClick={() => handleUpdateLineOffset(LINE_OFFSET_STEP_SEC)}
            >
              <span>{t('提前 0.5 秒')}</span>
              <span className="text-[10px] opacity-40">EARLIER</span>
            </button>
            <button
              type="button"
              className="flex items-baseline justify-between px-3 py-1.5 text-[12px] font-bold transition-colors hover:bg-[rgba(255,255,255,0.08)]"
              onClick={() => handleUpdateLineOffset(-LINE_OFFSET_STEP_SEC)}
            >
              <span>{t('延后 0.5 秒')}</span>
              <span className="text-[10px] opacity-40">LATER</span>
            </button>
            <button
              type="button"
              className="flex items-baseline justify-between px-3 py-1.5 text-[12px] font-bold transition-colors hover:bg-[rgba(255,255,255,0.08)]"
              onClick={() => handleUpdateLineOffset(0)}
            >
              <span>{t('重置本行偏移')}</span>
              <span className="text-[10px] opacity-40">RESET</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 单行歌词：高亮条 + 文本反色放大 + 间奏块；memo 避免高频进度更新重渲染全列表 */
const LyricRow = memo(function LyricRow({
  line,
  active,
  untimed = false,
  showTranslation = true,
  showOriginal = true,
  showRoman = true,
  lyricSize = 20,
  tlyricSize = 14,
  rlyricSize = 12,
  lyricBlur = false,
  lyricBlurPx = 2.5,
  lyricMaskOpacity = 1,
  lyricMaskBlur = 0,
  onSeek,
  onContextMenu,
  interlude,
  manualInactive,
}: {
  line: LyricLine
  active: boolean
  /** 无时间戳（纯音乐占位等）：不可点击 seek */
  untimed?: boolean
  /** 是否显示翻译行 */
  showTranslation?: boolean
  /** 是否显示原词行 */
  showOriginal?: boolean
  /** 是否显示罗马音行 */
  showRoman?: boolean
  /** 原文 / 翻译 / 罗马音字号（px，设置驱动） */
  lyricSize?: number
  tlyricSize?: number
  rlyricSize?: number
  /** 非当前行模糊（设置：开启歌词模糊） */
  lyricBlur?: boolean
  /** 非当前行模糊半径（px，设置：歌词模糊浓度） */
  lyricBlurPx?: number
  /** 当前行高亮遮罩不透明度 / 模糊半径（设置驱动） */
  lyricMaskOpacity?: number
  lyricMaskBlur?: number
  onSeek: (time: number) => void
  /** 行右键（歌词偏移菜单入口） */
  onContextMenu?: (event: React.MouseEvent) => void
  interlude: { show: boolean; remaining: number } | null
  /** 手动滚动模式：非当前行文字 scale(1.05) */
  manualInactive?: boolean
}) {
  const clickable = !untimed
  return (
    <div
      data-lyric-row
      className="lyric-row-transition mb-[10px] w-full text-left"
    >
      <div
        role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? () => onSeek(line.time) : undefined}
        onContextMenu={onContextMenu}
        className={cn(
          'lyric-line-active relative flex origin-left flex-col items-start overflow-hidden px-[130px] py-[10px] pl-[25px]',
          clickable &&
            'cursor-pointer hover:bg-[color-mix(in_srgb,var(--md-sys-color-on-surface)_4.5%,transparent)]'
        )}
      >
        
        <span
          aria-hidden="true"
          className="absolute inset-0 z-0 w-full transition-transform ease-[cubic-bezier(0.3,0,0.12,1)]"
          style={{
            backgroundColor: 'var(--md-sys-color-on-surface)',
            opacity: lyricMaskOpacity,
            filter: lyricMaskBlur > 0 ? `blur(${lyricMaskBlur}px)` : undefined,
            transform: active ? 'translateX(0)' : 'translateX(-101%)',
            transitionDuration: active ? '620ms' : '550ms',
          }}
        />
        
        <div
          className={cn('relative z-[1] min-w-0 origin-left')}
          style={{
            color: active
              ? 'var(--md-sys-color-surface)'
              : 'var(--md-sys-color-on-surface)',
            filter:
              !active && lyricBlur ? `blur(${lyricBlurPx}px)` : 'blur(0px)',
          }}
        >
          {showOriginal && (
            <p
              className={cn(
                'lyric-text m-0 break-words font-bold leading-[1.5]',
                active && 'lyric-text-active'
              )}
              style={{
                fontSize: lyricSize,
                transform: active
                  ? 'scale(1.15) translateX(26px)'
                  : manualInactive
                    ? 'scale(1.05)'
                    : 'scale(1)',
              }}
            >
              {line.text}
            </p>
          )}
          {showTranslation && line.translation && (
            <p
              className={cn(
                'lyric-text m-0 break-words font-bold leading-[1.5]',
                active && 'lyric-text-active'
              )}
              style={{
                fontSize: tlyricSize,
                transform: active
                  ? 'scale(1.15) translateX(26px)'
                  : manualInactive
                    ? 'scale(1.05)'
                    : 'scale(1)',
              }}
            >
              {line.translation}
            </p>
          )}
          {showRoman && line.roman && (
            <p
              className={cn(
                'lyric-text m-0 break-words font-bold leading-[1.5]',
                active && 'lyric-text-active'
              )}
              style={{
                fontSize: rlyricSize,
                transform: active
                  ? 'scale(1.15) translateX(26px)'
                  : manualInactive
                    ? 'scale(1.05)'
                    : 'scale(1)',
              }}
            >
              {line.roman}
            </p>
          )}
        </div>
      </div>
      {/* open class 驱动 0↔80px 展开；切行卸载即为 fast-close */}
      {interlude && (
        <div
          className={cn(
            'lyric-interlude-block relative left-0 flex flex-row items-center justify-center',
            interlude.show && 'open'
          )}
        >
          <div className="flex flex-row items-center justify-center">
            <div className="mr-[15px]">
              <span
                className="interlude-diamond relative block h-[28px] w-[28px] border-2"
                style={{ borderColor: 'var(--md-sys-color-on-surface)' }}
              >
                <span
                  className="absolute left-1/2 top-1/2 block h-[85%] w-[85%] -translate-x-1/2 -translate-y-1/2"
                  style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
                  aria-hidden="true"
                />
              </span>
            </div>
            <div className="relative flex w-full flex-col overflow-hidden">
              <span
                className="absolute right-0 top-px h-0 w-0 border-l-[6px] border-l-transparent"
                style={{
                  borderTop: '6px solid var(--md-sys-color-on-surface)',
                }}
                aria-hidden="true"
              />
              <span
                className="whitespace-nowrap text-[8px] font-bold tabular-nums"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
              >
                THE REMAINING TIME: {interlude.remaining}
              </span>
              <div
                className="mt-[2px] flex w-full flex-row items-center justify-between whitespace-nowrap px-1 py-0"
                style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
              >
                <span
                  className="text-[10px] font-bold"
                  style={{ color: 'var(--md-sys-color-surface)' }}
                >
                  MUSIC INTERLUDE
                </span>
                
                <svg
                  width="49"
                  height="8"
                  viewBox="0 0 49 8"
                  fill="none"
                  aria-hidden="true"
                >
                  {[
                    [1, 3],
                    [5, 1],
                    [8, 2],
                    [12, 2],
                    [16, 1],
                    [19, 2],
                    [23, 2],
                    [27, 1],
                    [30, 2],
                    [34, 1],
                    [40, 3],
                    [43, 1],
                    [46, 1],
                    [48, 1],
                  ].map(([x, w]) => (
                    <line
                      key={x}
                      x1={x}
                      y1="0"
                      x2={x}
                      y2="8"
                      stroke="var(--md-sys-color-surface)"
                      strokeWidth={w}
                    />
                  ))}
                </svg>
              </div>
              <div
                className="mt-[3px] h-[4px] w-full"
                style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
                aria-hidden="true"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
})
