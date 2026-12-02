/**
 * MKV 内嵌字幕与媒体探测的公共类型：提取选项、轨道信息与流式交付回调
 * 只声明数据形状，不含运行时逻辑，供探测、稀疏提取与流式交付共享
 */
import type { ParsedCue } from '@/lib/subtitleParser'

export interface MkvSubtitleTrack {
  /** MKV TrackNumber，与后端 ffmpeg stream index 不同 */
  trackNumber: number
  codecId: string
  language: string | null
  title: string | null
  label: string
  /** 文本类字幕才可前端提取 */
  supported: boolean
}

export interface ExtractedSubtitle {
  content: string
  format: 'srt' | 'ass'
}

export interface ExtractOptions {
  headers?: Record<string, string>
  signal?: AbortSignal
  knownSize?: number
  /** 进度回调（0-100 整数） */
  onProgress?: (pct: number) => void
  /** 当前播放时间（秒）：稀疏提取优先取附近锚点，保证跳转后字幕先到位 */
  getPriorityTime?: () => number | null
}

export interface MkvMediaInfo {
  /** 音轨编码列表（通用小写名，如 dts / ac3 / aac） */
  audioCodecs: string[]
  /** 可前端提取的文本字幕轨数量 */
  textSubtitleTracks: number
}

export interface RawSubtitleFrame {
  timestampMs: number
  durationMs: number | null
  data: Uint8Array
}

/** 流式交付的字幕文本块 */
export interface SubtitleStreamChunk {
  cues?: ParsedCue[]
  /** ASS：完整头部 + Format 行 + 本批 Dialogue（独立可解析）；SRT：本批条目，序号全局连续 */
  text: string
  format: 'srt' | 'ass'
  /** PGS 位图轨（渲染层只能走兼容位图路径，libass 不支持） */
  bitmap?: boolean
}

export interface StreamOptions extends ExtractOptions {
  /** 每批字幕文本回调（批内按时间升序，批间时间递增） */
  onChunk: (chunk: SubtitleStreamChunk) => void
  /**
   * ASS/SSA 增量文本：首块带头与 [Events]，后续只有 Dialogue，顺序拼接成完整脚本
   * onChunk.text 则每批重复带头部，供逐批独立解析
   */
  onSource?: (delta: { text: string; first: boolean }) => void
}
