/**
 * 字幕文本装配：帧序列 → SRT / ASS 文本，时间轴与轨道头在此统一处理
 * 纯函数，不触碰网络与解复用状态
 */
import type { DemuxedTrack } from '@/lib/mkv/matroska-demuxer'
import { assDialogueLine, assScriptPrologue } from './ass-source'
import type { RawSubtitleFrame } from './mkv-types'

/** 单帧 → SRT 条目（空文本返回空串） */
export function srtEntry(
  idx: number,
  f: RawSubtitleFrame,
  endMs: number
): string {
  const text = utf8.decode(f.data).trim()
  if (!text) return ''
  return `${idx}\n${msToSrtTime(f.timestampMs)} --> ${msToSrtTime(endMs)}\n${text}\n`
}

/** ASS 轨道头（codecPrivate 或内置默认） */
export function assTrackHeader(track: DemuxedTrack): string {
  return track.codecPrivate && track.codecPrivate.byteLength > 0
    ? utf8.decode(track.codecPrivate).replace(/\r\n/g, '\n').replace(/\s+$/, '')
    : '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,16,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1'
}

/** 帧显示区间：显式 BlockDuration 优先，否则延续到下一帧出现 */
export function frameEndMs(frames: RawSubtitleFrame[], i: number): number {
  const f = frames[i]!
  if (f.durationMs && f.durationMs > 0) return f.timestampMs + f.durationMs
  const next = frames[i + 1]
  if (next) return next.timestampMs
  return f.timestampMs + 3000 // 末帧显示 3s
}

export function msToSrtTime(ms: number): string {
  const cs = Math.floor(ms / 10) % 100
  const s = Math.floor(ms / 1000) % 60
  const m = Math.floor(ms / 60000) % 60
  const h = Math.floor(ms / 3600000)
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad2(cs)}`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export const utf8 = new TextDecoder('utf-8')

/** S_TEXT/UTF8 → SRT：帧即条目文本（可能多行） */
export function assembleSrt(frames: RawSubtitleFrame[]): string {
  const parts: string[] = []
  for (let i = 0; i < frames.length; i++) {
    const text = utf8.decode(frames[i]!.data).trim()
    if (!text) continue
    parts.push(
      `${i + 1}\n${msToSrtTime(frames[i]!.timestampMs)} --> ${msToSrtTime(
        frameEndMs(frames, i)
      )}\n${text}\n`
    )
  }
  return parts.join('\n')
}

/**
 * S_TEXT/ASS → ASS：codecPrivate 为头部，帧为 9 字段 Dialogue（去掉前两字段）
 * Dialogue 必须追加在头部之后新开的 [Events] 段，否则落在 [Fonts] 段会被跳过
 */
export function assembleAss(
  track: DemuxedTrack,
  frames: RawSubtitleFrame[]
): string {
  const lines: string[] = [assScriptPrologue(assTrackHeader(track)).trimEnd()]
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    lines.push(
      assDialogueLine(utf8.decode(f.data), f.timestampMs, frameEndMs(frames, i))
    )
  }
  return lines.join('\n') + '\n'
}
