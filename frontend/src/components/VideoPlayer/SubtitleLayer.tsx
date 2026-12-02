/**
 * 字幕渲染分派：ASS/SSA 且脚本已定型时用 libass，
 * 其余情况与 libass 初始化失败时用兼容层
 * libass 就绪前由兼容层顶着，任何一步失败都退回兼容层，字幕不会消失
 */
import { useState } from 'react'
import type { ParsedCue } from '@/lib/subtitleParser'
import {
  detectLibassSupport,
  resolveSubtitleRenderer,
  type LibassSupportResult,
  type SubtitleRendererPreference,
} from '@/lib/subtitle-renderer-support'
import type { SubtitleTrack } from '@/hooks/useSubtitles'
import { SubtitleOverlay } from './SubtitleOverlay'
import { LibassSubtitleLayer } from './LibassSubtitleLayer'

interface SubtitleLayerProps {
  video: HTMLVideoElement | null
  cues: ParsedCue[]
  enabled: boolean
  fontScale: number
  offset: number
  shiftX?: number
  shiftY?: number
  strokeWidth?: number
  shadowBlur?: number
  fontFamily?: string
  /** 当前字幕轨（libass 需要 source.text / bitmap / sourceComplete） */
  track?: SubtitleTrack | null
  /** 轨道标识：变化时重建 libass 实例并重置就绪与失败状态 */
  trackKey: string
  rendererPreference: SubtitleRendererPreference
}

export function SubtitleLayer({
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
  track,
  trackKey,
  rendererPreference,
}: SubtitleLayerProps) {
  // 能力探测只做一次：运行期不会突然多出 OffscreenCanvas
  const [support] = useState<LibassSupportResult>(() => detectLibassSupport())
  const renderer = resolveSubtitleRenderer({
    preference: rendererPreference,
    supported: support.supported,
    bitmap: Boolean(track?.bitmap),
    hasSource: Boolean(track?.source?.text),
    sourceComplete: track?.sourceComplete !== false,
  })

  const fallback = (
    <SubtitleOverlay
      video={video}
      cues={cues}
      enabled={enabled}
      fontScale={fontScale}
      offset={offset}
      shiftX={shiftX}
      shiftY={shiftY}
      strokeWidth={strokeWidth}
      shadowBlur={shadowBlur}
      fontFamily={fontFamily}
    />
  )

  return enabled && renderer === 'libass' && track?.source?.text ? (
    <LibassSubtitleLayer
      key={JSON.stringify([trackKey, fontFamily])}
      video={video}
      source={track.source.text}
      trackKey={trackKey}
      fontFamily={fontFamily}
      offset={offset}
      fallback={fallback}
    />
  ) : (
    fallback
  )
}
