/**
 * playsvideo 内嵌字幕 → ZViewer 字幕管线的桥接层
 *
 * playsvideo 提取内嵌字幕后只给出本机 <track> 与 blob URL，而同步观影要把
 * ParsedCue[] 经 socket 全量广播，blob URL 无法跨客户端传递。
 * 这里从 track 取回 WebVTT、解析为 ParsedCue[]，经发布订阅交给 useSubtitles，
 * 渲染与广播沿用既有管线。
 * 结果带世代号，旧会话迟到的提取结果被丢弃。
 */
import {
  parseSubtitle,
  type ParsedCue,
  type SubtitleFormat,
} from '@/lib/subtitleParser'
import type { SubtitleParseResponse } from '@/lib/subtitle-parser.worker'

// 多条几 MB 的 ASS/SSA 轨道并发解析会卡主线程数秒，解析下放 worker

let parserWorker: Worker | null = null
let parserWorkerBroken = false

/**
 * 尝试在 worker 中解析字幕文本
 *
 * @returns 解析结果；worker 不可用时返回 null，调用方回退 parseSubtitle
 */
function parseOffMainThread(
  text: string,
  format: SubtitleFormat
): Promise<ParsedCue[] | null> {
  if (parserWorkerBroken) return Promise.resolve(null)
  if (!parserWorker) {
    try {
      parserWorker = new Worker(
        new URL('../../../lib/subtitle-parser.worker.ts', import.meta.url),
        { type: 'module' }
      )
    } catch (err) {
      console.warn(
        '[playsvideo-subtitles] 解析 worker 创建失败，回退主线程解析:',
        err
      )
      parserWorkerBroken = true
      return Promise.resolve(null)
    }
  }
  const worker = parserWorker
  return new Promise((resolve) => {
    const cleanup = () => {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
    }
    const onMessage = (e: MessageEvent<SubtitleParseResponse>) => {
      cleanup()
      if (e.data.error) {
        console.warn('[playsvideo-subtitles] worker 解析失败:', e.data.error)
      }
      resolve(e.data.cues)
    }
    // worker 脚本加载或运行级错误（404、CSP）：终止并标记损坏，后续直接走主线程
    const onError = (err: ErrorEvent) => {
      cleanup()
      console.warn(
        '[playsvideo-subtitles] 解析 worker 出错，回退主线程:',
        err.message
      )
      parserWorkerBroken = true
      try {
        worker.terminate()
      } catch {
        /* ignore */
      }
      parserWorker = null
      resolve(null)
    }
    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    worker.postMessage({ text, format })
  })
}

/** playsvideo 提取出的一条内嵌字幕轨，已解析为内部格式 */
export interface PlaysVideoEmbeddedSubtitle {
  /** 轨道序号（对应 playsvideo 的 SubtitleTrackInfo.index） */
  index: number
  /** 展示标签（语言 + 名称） */
  label: string
  /** ISO 639-2/T 语言代码，未知为 null */
  language: string | null
  /** 原始编码（srt / ass / ssa / webvtt / tx3g / ttml） */
  codec: string
  cues: ParsedCue[]
}

type Listener = (subtitle: PlaysVideoEmbeddedSubtitle) => void

const listeners = new Set<Listener>()

/** 当前会话世代；引擎每次 attach 递增 */
let generation = 0

export function getPlaysVideoSubtitleGeneration(): number {
  return generation
}

/**
 * 开启新会话，作废旧会话的提取结果
 * @returns 新世代号，发布时回传
 */
export function resetPlaysVideoSubtitles(): number {
  generation += 1
  return generation
}

/**
 * 发布一条提取完成的字幕轨，世代不匹配的迟到结果直接丢弃
 */
export function publishPlaysVideoSubtitle(
  gen: number,
  subtitle: PlaysVideoEmbeddedSubtitle
): void {
  if (gen !== generation) return
  for (const listener of listeners) {
    try {
      listener(subtitle)
    } catch (err) {
      console.error('[playsvideo-subtitles] 订阅者处理失败:', err)
    }
  }
}

/** 订阅内嵌字幕提取结果，返回取消订阅函数 */
export function subscribePlaysVideoSubtitles(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 从 playsvideo 挂载的 <track> 取回 WebVTT 并解析为 ParsedCue[]
 *
 * 直接 fetch blob URL 而不读 track.track.cues：blob 同源，fetch 必然成功，
 * 也不必切轨道 mode，避免与 playsvideo 自己的 mode 管理冲突
 *
 * @returns 轨道无内容时返回空数组
 */
export async function fetchPlaysVideoTrackCues(
  element: HTMLTrackElement,
  signal?: AbortSignal
): Promise<ParsedCue[]> {
  const src = element.src
  // 只认 playsvideo 创建的 blob: 轨道；其他 <track>（如 ArtPlayer 占位轨道）读不出内容
  if (!src || !src.startsWith('blob:')) return []
  let text: string
  try {
    const res = await fetch(src, signal ? { signal } : undefined)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    text = await res.text()
  } catch (err) {
    if (signal?.aborted) return []
    console.warn(
      '[playsvideo-subtitles] 读取字幕 blob 失败:',
      err instanceof Error ? err.message : err
    )
    return []
  }
  if (!text.trim()) return []
  const viaWorker = await parseOffMainThread(text, 'vtt')
  if (viaWorker) return viaWorker
  return parseSubtitle(text, 'vtt')
}
