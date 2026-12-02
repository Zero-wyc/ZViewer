/**
 * 字幕文本片段：单帧 → SRT 条目、ASS 轨道头与时间码格式化
 * 纯函数，不触碰网络与解复用状态，流式交付与文本装配共用
 */
import type { DemuxedTrack } from '@/lib/mkv/matroska-demuxer'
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
