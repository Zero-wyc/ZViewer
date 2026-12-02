/**
 * 兼容字幕层：直接用 HTML/CSS 渲染 ParsedCue[]，替代原生 <track> + ::cue
 *
 * 监听 timeupdate、seeked 按当前时间取激活 cue，按 line、position、align 定位
 * 字号是画面高度百分比，按扣掉黑边后的实际画面换算 px
 * pointer-events: none，只在实际激活集合变化时更新 state
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ParsedCue } from '@/lib/subtitleParser'
import { resolveSubtitleRenderMetrics } from '@/modules/subtitles/render-metrics'

interface SubtitleOverlayProps {
  video: HTMLVideoElement | null
  cues: ParsedCue[]
  enabled: boolean
  /** 字号：占画面高度的百分比，渲染时按实际画面高度换算成 px */
  fontScale: number
  offset: number // 秒，正值延迟显示
  shiftX?: number // 百分比，-50~50，正值右移
  shiftY?: number // 百分比，-50~50，正值下移
  strokeWidth?: number // 描边宽度（720p 基准 px，0~4），0 表示无描边
  shadowBlur?: number // 阴影模糊半径（720p 基准 px，0~12），0 表示无阴影
  fontFamily?: string // CSS font-family，空串表示默认
}

/** 计算字幕元素的 CSS transform */
function getTransform(
  line: number,
  align: 'left' | 'center' | 'right'
): string {
  const translateX =
    align === 'center' ? '-50%' : align === 'right' ? '-100%' : '0%'
  const translateY = line > 50 ? '-100%' : '0%'
  return `translate(${translateX}, ${translateY})`
}

/** 同一槽位判定阈值：line 差值小于该值视为同一区域（百分比高度） */
const LINE_SLOT_THRESHOLD = 7
/** 槽位步进：重叠 cue 逐条下移的间距（百分比高度） */
const LINE_SLOT_STEP = 9

/**
 * 计算激活 cue 的垂直位置，避免重叠
 *
 * 同一时刻可能有多条激活 cue（双语、ASS 多层、ffmpeg 提取时间轴重叠），
 * line 相同或相近时直接渲染会叠字
 * 按 line 升序分配槽位，每条不低于前一条加步进，无重叠的保持原位
 */
function layoutCues(
  cues: ParsedCue[]
): Array<ParsedCue & { resolvedLine: number }> {
  const sorted = [...cues].sort((a, b) => (a.line ?? 100) - (b.line ?? 100))
  const result: Array<ParsedCue & { resolvedLine: number }> = []
  for (const cue of sorted) {
    const base = cue.line ?? 100
    const prev = result[result.length - 1]
    const resolvedLine =
      prev && base < prev.resolvedLine + LINE_SLOT_THRESHOLD
        ? prev.resolvedLine + LINE_SLOT_STEP
        : base
    result.push({ ...cue, resolvedLine })
  }
  return result
}

export function SubtitleOverlay({
  video,
  cues,
  enabled,
  fontScale,
  offset,
  shiftX = 0,
  shiftY = 0,
  strokeWidth = 0,
  shadowBlur = 4,
  fontFamily = '',
}: SubtitleOverlayProps) {
  const [activeCues, setActiveCues] = useState<ParsedCue[]>([])
  const [pictureRect, setPictureRect] = useState({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  })
  useEffect(() => {
    if (!video) return
    const update = () => {
      const width = video.clientWidth,
        height = video.clientHeight
      const scale = Math.min(
        width / (video.videoWidth || width || 1),
        height / (video.videoHeight || height || 1)
      )
      const w = (video.videoWidth || width) * scale
      const h = (video.videoHeight || height) * scale
      setPictureRect({
        x: (width - w) / 2,
        y: (height - h) / 2,
        width: w,
        height: h,
      })
    }
    const observer = new ResizeObserver(update)
    observer.observe(video)
    video.addEventListener('loadedmetadata', update)
    video.addEventListener('resize', update)
    update()
    return () => {
      observer.disconnect()
      video.removeEventListener('loadedmetadata', update)
      video.removeEventListener('resize', update)
    }
  }, [video])
  // 缓存上次激活的 cue 索引字符串，避免不必要的状态更新
  const lastKeyRef = useRef('')

  useEffect(() => {
    lastKeyRef.current = ''
    if (!video || !enabled || cues.length === 0) {
      // 不在这里同步 setState（react-hooks/set-state-in-effect），
      // 关闭时的显示由渲染期 guard 兜住，重新启用后 lastKey 已复位会重算
      lastKeyRef.current = ''
      return
    }

    const update = () => {
      const time = video.currentTime - offset
      const active: ParsedCue[] = []
      for (let i = 0; i < cues.length; i++) {
        if (time >= cues[i].start && time < cues[i].end) {
          active.push(cues[i])
        }
      }
      // 仅当激活 cue 集合变化时更新 state
      const key = active.map((c) => `${c.start}:${c.end}`).join('|')
      if (key !== lastKeyRef.current) {
        lastKeyRef.current = key
        setActiveCues(active)
      }
    }

    video.addEventListener('timeupdate', update)
    video.addEventListener('seeked', update)
    video.addEventListener('play', update)
    update()

    return () => {
      video.removeEventListener('timeupdate', update)
      video.removeEventListener('seeked', update)
      video.removeEventListener('play', update)
    }
  }, [video, cues, enabled, offset])

  // 防重叠布局：重叠 cue 垂直堆叠，useMemo 须在 early return 之前
  const laidOut = useMemo(
    () => layoutCues(activeCues.filter((c) => !c.bitmap)),
    [activeCues]
  )

  // 字号按实际画面高度换算 px，描边与阴影同步等比缩放
  const metrics = useMemo(
    () =>
      resolveSubtitleRenderMetrics({
        fontScale,
        pictureHeight: pictureRect.height,
        strokeWidth,
        shadowBlur,
      }),
    [fontScale, pictureRect.height, strokeWidth, shadowBlur]
  )

  // 轨道清空或关闭时不渲染旧 cue，避免残留一帧
  if (!enabled || cues.length === 0 || activeCues.length === 0) return null

  return (
    <div
      className="pointer-events-none absolute inset-0 z-10"
      style={{ overflow: 'hidden' }}
      data-subtitle-compat=""
    >
      {activeCues
        .filter((c) => c.bitmap)
        .map((cue, i) => {
          const b = cue.bitmap!
          if (!b.src.startsWith('data:image/png;base64,')) return null
          return (
            <img
              key={`bitmap:${cue.start}:${i}`}
              src={b.src}
              alt=""
              style={{
                position: 'absolute',
                left:
                  pictureRect.x +
                  pictureRect.width * (b.x / b.canvasWidth + shiftX / 100),
                top:
                  pictureRect.y +
                  pictureRect.height * (b.y / b.canvasHeight + shiftY / 100),
                width: (pictureRect.width * b.width) / b.canvasWidth,
                height: (pictureRect.height * b.height) / b.canvasHeight,
              }}
            />
          )
        })}
      {laidOut.map((cue, i) => {
        const line = cue.resolvedLine
        // 垂直位移叠加在防重叠布局后的行位置上（百分比容器高）
        const top = line + shiftY
        // 水平位移叠加在 cue 原始位置上（百分比容器宽）
        const position = (cue.position ?? 50) + shiftX
        const align = cue.align ?? 'center'

        return (
          <div
            key={`${cue.start}:${cue.end}:${i}`}
            dangerouslySetInnerHTML={{ __html: cue.text }}
            style={{
              position: 'absolute',
              left: `${position}%`,
              top: `${top}%`,
              transform: getTransform(line, align),
              maxWidth: '90%',
              fontSize: `${metrics.fontSizePx}px`,
              lineHeight: '1.4',
              color: '#ffffff',
              backgroundColor: 'transparent',
              // 描边：paint-order 让描边在填充之下，不侵蚀字形
              ...(metrics.strokeWidthPx > 0
                ? {
                    WebkitTextStroke: `${metrics.strokeWidthPx}px rgba(0, 0, 0, 0.9)`,
                    paintOrder: 'stroke fill',
                  }
                : {}),
              // 阴影：模糊半径可调，0 关闭
              textShadow:
                metrics.shadowBlurPx > 0
                  ? `0 0 ${metrics.shadowBlurPx}px rgba(0, 0, 0, 0.9)`
                  : 'none',
              textAlign: align,
              whiteSpace: 'pre-wrap',
              wordWrap: 'break-word',
              padding: '0 0.3em',
              ...(fontFamily ? { fontFamily } : {}),
            }}
          />
        )
      })}
    </div>
  )
}
