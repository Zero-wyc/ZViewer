/**
 * 字幕渲染层分派器。
 *
 * 根据「本机偏好 + 环境能力 + 轨道形态」选择渲染器：
 *  - libass（JASSUB/wasm）：ASS/SSA 且脚本已定型
 *  - 兼容层（原 HTML 实现）：其它所有情况，以及 libass 初始化失败时
 *
 * 设计原则：libass 就绪前先由兼容层顶着，就绪后无缝切走；任一步失败都退回
 * 兼容层——绝不出现「字幕整个消失」。
 */
import { useCallback, useState } from 'react'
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
  /** 轨道标识：变化时重建 libass 实例并重置就绪/失败状态 */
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
  /** 已就绪的轨道 key（libass 画布已出字） */
  const [readyKey, setReadyKey] = useState<string | null>(null)
  /** 初始化失败过的轨道 key（本轨永久回退兼容层，切轨重试） */
  const [failedKey, setFailedKey] = useState<string | null>(null)

  const renderer = resolveSubtitleRenderer({
    preference: rendererPreference,
    supported: support.supported,
    bitmap: Boolean(track?.bitmap),
    hasSource: Boolean(track?.source?.text),
    sourceComplete: track?.sourceComplete !== false,
  })

  const wantLibass = enabled && renderer === 'libass' && failedKey !== trackKey
  const libassReady = wantLibass && readyKey === trackKey

  const handleReady = useCallback(() => setReadyKey(trackKey), [trackKey])
  const handleUnavailable = useCallback(
    (reason: string) => {
      console.warn(
        `[subtitle] libass 不可用，回退兼容模式（${reason}）：${trackKey}`
      )
      setFailedKey(trackKey)
    },
    [trackKey]
  )

  return (
    <>
      {wantLibass && track?.source?.text ? (
        <LibassSubtitleLayer
          key={trackKey}
          video={video}
          source={track.source.text}
          trackKey={trackKey}
          offset={offset}
          onReady={handleReady}
          onUnavailable={handleUnavailable}
        />
      ) : null}
      {/* libass 就绪前由兼容层顶着；就绪后不再渲染，避免双层字幕重影 */}
      {!libassReady ? (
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
      ) : null}
    </>
  )
}
