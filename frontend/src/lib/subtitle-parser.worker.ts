/**
 * 字幕解析 Worker：把 parseSubtitle 移出主线程，避免大轨道卡 UI。
 * 调用方需带主线程回退，worker 构建失败（如 CSP）时仍可解析
 */
import { parseSubtitle, type SubtitleFormat } from './subtitleParser'

export interface SubtitleParseRequest {
  text: string
  format: SubtitleFormat
}

export interface SubtitleParseResponse {
  cues: import('./subtitleParser').ParsedCue[]
  error?: string
}

self.onmessage = (e: MessageEvent<SubtitleParseRequest>) => {
  const { text, format } = e.data
  try {
    self.postMessage({
      cues: parseSubtitle(text, format),
    } satisfies SubtitleParseResponse)
  } catch (err) {
    self.postMessage({
      cues: [],
      error: String(err),
    } satisfies SubtitleParseResponse)
  }
}
