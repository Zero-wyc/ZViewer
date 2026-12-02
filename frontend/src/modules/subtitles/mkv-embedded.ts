/**
 * MKV 内嵌字幕提取：用 MatroskaDemuxer 流式解复用，避免整文件载入 WASM 堆
 * 小文件全量扫描；大文件走 Cues 锚点的稀疏 Range 提取，只读块头、负载按字节跳过
 * 按播放位置优先提取附近锚点；支持 S_TEXT/UTF8、SSA/ASS、WEBVTT 与 S_HDMV/PGS
 */
import {
  MatroskaDemuxer,
  type DemuxedFrame,
  type DemuxedTrack,
} from '@/lib/mkv/matroska-demuxer'
import { TRACK_TYPE } from '@/lib/mkv/ebml'
import { parseSegmentDataStart, positiveFileSize } from '@/lib/mkv/ebml-parse'
import { PgsDecoder } from './pgs-decoder'
import { assDialogueLine, assScriptPrologue } from './ass-source'
import { t as translate } from '@/i18n'
import type {
  ExtractOptions,
  ExtractedSubtitle,
  MkvMediaInfo,
  MkvSubtitleTrack,
  RawSubtitleFrame,
  StreamOptions,
} from './mkv-types'
import {
  RangeFetcher,
  SparseWindow,
  SPARSE_CONCURRENCY,
  SPARSE_MAX_FAIL_RATIO,
  SPARSE_WINDOW,
  createAnchorScheduler,
  extractSparse,
  parseCuesAnchors,
  walkAnchorSegment,
} from './mkv-sparse'
import {
  assembleAss,
  assembleSrt,
  assTrackHeader,
  srtEntry,
  utf8,
} from './mkv-text'

export type {
  ExtractOptions,
  ExtractedSubtitle,
  MkvMediaInfo,
  MkvSubtitleTrack,
  StreamOptions,
  SubtitleStreamChunk,
} from './mkv-types'

/** 探测时最多预取的头部字节数（Tracks 元素必须在其中收齐） */
const PROBE_HEAD_BYTES = 4 * 1024 * 1024
/** 该大小以下走全量流式提取 */
const FULL_STREAM_LIMIT = 512 * 1024 * 1024

/** 字幕轨编码 → 是否前端可提取（文本类） */
function isTextSubtitleCodec(codecId: string): boolean {
  return (
    codecId === 'S_TEXT/UTF8' ||
    codecId === 'S_TEXT/SSA' ||
    codecId === 'S_TEXT/ASS' ||
    codecId === 'S_TEXT/WEBVTT'
  )
}

function trackLabel(t: DemuxedTrack): string {
  return (
    t.name ||
    t.language ||
    translate('轨道 {{trackNumber}}', { trackNumber: t.trackNumber })
  )
}

/** Range 拉取文件头并解析 Tracks，返回字幕轨列表 */
export async function probeMkvSubtitleTracks(
  url: string,
  headers?: Record<string, string>,
  signal?: AbortSignal
): Promise<MkvSubtitleTrack[]> {
  const { tracks } = await probeHead(url, headers, signal, undefined, false)
  return tracks
    .filter((t) => t.trackType === TRACK_TYPE.SUBTITLE)
    .map((t) => ({
      trackNumber: t.trackNumber,
      codecId: t.codecId,
      language: t.language,
      title: t.name,
      label: trackLabel(t),
      supported: isTextSubtitleCodec(t.codecId) || t.codecId === 'S_HDMV/PGS',
    }))
}

/** Matroska 音轨 CodecID → 通用小写编码名（与 ffprobe 一致） */
function matroskaAudioCodecName(codecId: string): string {
  const raw = codecId.startsWith('A_') ? codecId.slice(2) : codecId
  if (raw === 'MPEG/L3' || raw === 'MPEG/L2') return 'mp3'
  if (raw === 'AC3') return 'ac3'
  if (raw === 'EAC3') return 'eac3'
  return raw.toLowerCase()
}

/** 探测音轨编码与文本字幕轨数，用于判断是否需要 WASM 引擎 */
export async function probeMkvMediaInfo(
  url: string,
  headers?: Record<string, string>,
  signal?: AbortSignal
): Promise<MkvMediaInfo> {
  const { tracks } = await probeHead(url, headers, signal, undefined, false)
  const audioCodecs = tracks
    .filter((t) => t.trackType === TRACK_TYPE.AUDIO && t.codecId)
    .map((t) => matroskaAudioCodecName(t.codecId))
  const textSubtitleTracks = tracks.filter(
    (t) => t.trackType === TRACK_TYPE.SUBTITLE && isTextSubtitleCodec(t.codecId)
  ).length
  return { audioCodecs, textSubtitleTracks }
}

interface HeadInfo {
  durationSec: number | null
  tracks: DemuxedTrack[]
  /** Info 的 timestampScale 换算为毫秒/单位 */
  tsScaleMs: number
  /** 文件总大小（字节）；服务器未给 Content-Range 时为 null */
  size: number | null
  /** Segment 数据区起始绝对偏移 */
  segmentDataStart: number
}

/** 拉取文件头解析轨道表与时基，读到 Tracks 即取消；兼容服务器忽略 Range */
async function probeHead(
  url: string,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  knownSize?: number,
  needSize = true
): Promise<HeadInfo> {
  const res = await fetch(url, {
    headers: { ...headers, Range: `bytes=0-${PROBE_HEAD_BYTES - 1}` },
    signal,
  })
  if (!res.ok && res.status !== 206) {
    throw new Error(
      translate('探测失败：HTTP {{status}}', { status: res.status })
    )
  }
  // 文件总大小（Content-Range: bytes 0-N-1/total）
  const cr = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')
  let size = positiveFileSize(Number(cr?.[1]))
  if (size === null && res.status === 200) {
    size = positiveFileSize(Number(res.headers.get('content-length')))
  }
  size ??= positiveFileSize(knownSize)

  const reader = res.body?.getReader()
  if (!reader) throw new Error(translate('响应无数据流'))

  let tracks: DemuxedTrack[] | null = null
  let tsScaleMs = 1 // 默认 timestampScale=1e6ns → 1ms
  let durationSec: number | null = null
  let firstChunk: Uint8Array | null = null
  const demuxer = new MatroskaDemuxer({
    onTracks: (t) => {
      tracks = t
    },
    onInfo: (info) => {
      tsScaleMs = info.timestampScaleNs / 1e6
      durationSec = info.durationSec
    },
  })

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!firstChunk && value.length > 0) firstChunk = value
      demuxer.append(value)
      if (tracks) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  } finally {
    reader.cancel().catch(() => undefined)
  }

  if (!tracks) {
    throw new Error(
      translate('文件头部未解析到 Tracks（可能不是 MKV 或头部损坏）')
    )
  }
  if (!firstChunk) throw new Error(translate('响应无数据'))

  // CORS CDN 可能隐藏 Content-Range，但 HEAD 的 Content-Length 可读
  if (needSize && size === null && res.status === 206) {
    const controller = new AbortController()
    const abort = () => controller.abort(signal?.reason)
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(() => controller.abort(), 4000)
    try {
      const head = await fetch(url, {
        method: 'HEAD',
        headers,
        signal: controller.signal,
      })
      if (head.ok)
        size = positiveFileSize(Number(head.headers.get('content-length')))
    } catch (err) {
      if (signal?.aborted) throw err
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
    }
  }

  // Segment 数据区起点：EBML 头 + Segment ID + Segment Size
  const segmentDataStart = parseSegmentDataStart(firstChunk)
  return { tracks, tsScaleMs, size, segmentDataStart, durationSec }
}

/** 提取单轨字幕的便捷封装 */
export async function extractMkvSubtitleTrack(
  url: string,
  trackNumber: number,
  opts: ExtractOptions = {}
): Promise<ExtractedSubtitle> {
  const result = await extractMkvSubtitleTracks(url, [trackNumber], opts)
  const sub = result.get(trackNumber)
  if (!sub)
    throw new Error(translate('未找到字幕轨 #{{trackNumber}}', { trackNumber }))
  return sub
}

/**
 * 提取多条字幕轨，一次遍历完成：≤512MB 全量顺序扫描，更大文件走稀疏 Range
 * 稀疏模式只读块头、跳过音视频负载
 * @returns Map<trackNumber, ExtractedSubtitle>
 */
export async function extractMkvSubtitleTracks(
  url: string,
  trackNumbers: number[],
  opts: ExtractOptions = {}
): Promise<Map<number, ExtractedSubtitle>> {
  const { tracks, tsScaleMs, size, segmentDataStart } = await probeHead(
    url,
    opts.headers,
    opts.signal,
    opts.knownSize
  )
  const trackMap = new Map<number, DemuxedTrack>()
  for (const n of trackNumbers) {
    const t = tracks.find((x) => x.trackNumber === n)
    if (
      t &&
      t.trackType === TRACK_TYPE.SUBTITLE &&
      isTextSubtitleCodec(t.codecId)
    ) {
      trackMap.set(n, t)
    }
  }
  if (trackMap.size === 0) {
    throw new Error(translate('指定的轨道不含可提取的文本字幕轨'))
  }

  let framesByTrack: Map<number, RawSubtitleFrame[]>
  let usedSparse = false
  if (size != null && size > FULL_STREAM_LIMIT) {
    try {
      framesByTrack = await extractSparse(
        url,
        trackMap,
        size,
        segmentDataStart,
        tsScaleMs,
        opts
      )
      usedSparse = true
    } catch (err) {
      console.info(
        '[mkv-embedded] 稀疏提取不可用，回退全量扫描：',
        err instanceof Error ? err.message : err
      )
      framesByTrack = await extractFullStream(url, trackMap, opts)
    }
  } else {
    framesByTrack = await extractFullStream(url, trackMap, opts)
  }
  void usedSparse

  // 文本轨常见 ContentCompAlgo=1，两条路径统一解压
  await inflateTrackFrames(trackMap, framesByTrack)

  const out = new Map<number, ExtractedSubtitle>()
  for (const [n, track] of trackMap) {
    const frames = framesByTrack.get(n) ?? []
    if (frames.length === 0) continue
    if (track.codecId === 'S_TEXT/ASS' || track.codecId === 'S_TEXT/SSA') {
      out.set(n, { content: assembleAss(track, frames), format: 'ass' })
    } else {
      out.set(n, { content: assembleSrt(frames), format: 'srt' })
    }
  }
  if (out.size === 0) throw new Error(translate('字幕轨为空'))
  return out
}

async function extractFullStream(
  url: string,
  trackMap: Map<number, DemuxedTrack>,
  opts: ExtractOptions
): Promise<Map<number, RawSubtitleFrame[]>> {
  const res = await fetch(url, { headers: opts.headers, signal: opts.signal })
  if (!res.ok)
    throw new Error(
      translate('提取失败：HTTP {{status}}', { status: res.status })
    )
  const reader = res.body?.getReader()
  if (!reader) throw new Error(translate('响应无数据流'))

  const framesByTrack = new Map<number, RawSubtitleFrame[]>()
  for (const n of trackMap.keys()) framesByTrack.set(n, [])

  const demuxer = new MatroskaDemuxer({
    onFrame: (f: DemuxedFrame) => {
      const list = framesByTrack.get(f.trackNumber)
      if (list) {
        list.push({
          timestampMs: f.timestampMs,
          durationMs: f.durationMs,
          data: f.data,
        })
      }
    },
  })

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      demuxer.append(value)
    }
  } finally {
    reader.cancel().catch(() => undefined)
  }

  // zlib 解压由上层 extractMkvSubtitleTracks 统一处理
  return framesByTrack
}

/** 对启用 zlib 压缩的轨道批量解压帧数据 */
async function inflateTrackFrames(
  trackMap: Map<number, DemuxedTrack>,
  framesByTrack: Map<number, RawSubtitleFrame[]>
): Promise<void> {
  for (const [n, track] of trackMap) {
    for (const f of framesByTrack.get(n) ?? [])
      f.data = await restoreSubtitleData(track, f.data)
  }
}

async function restoreSubtitleData(
  track: DemuxedTrack,
  data: Uint8Array
): Promise<Uint8Array> {
  if (track.contentCompAlgo === -1) return data
  if (track.contentCompAlgo === 0) return inflateZlib(data)
  if (track.contentCompAlgo === 3) {
    const prefix = track.contentCompSettings ?? new Uint8Array(0)
    const restored = new Uint8Array(prefix.length + data.length)
    restored.set(prefix)
    restored.set(data, prefix.length)
    return restored
  }
  throw new Error(
    translate('不支持的帧压缩算法 {{contentCompAlgo}}', {
      contentCompAlgo: track.contentCompAlgo,
    })
  )
}

/** DecompressionStream('deflate') = zlib（RFC1950）封装 */
async function inflateZlib(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate')
  const stream = new Blob([data as unknown as BlobPart])
    .stream()
    .pipeThrough(ds)
  const buf = await new Response(stream).arrayBuffer()
  return new Uint8Array(buf)
}

/** 流式批大小（帧数） */
const STREAM_FLUSH_FRAMES = 2000
/** 流式 flush 时间上限：未达批大小时超过该间隔强制交付 */
const STREAM_FLUSH_INTERVAL_MS = 3000

/** 流式提取：边提取边交付，首段字幕到位即可播放；每批文本独立可解析 */
export async function streamMkvSubtitleTrack(
  url: string,
  trackNumber: number,
  opts: StreamOptions
): Promise<void> {
  const { tracks, tsScaleMs, size, segmentDataStart, durationSec } =
    await probeHead(url, opts.headers, opts.signal, opts.knownSize)
  const track = tracks.find((t) => t.trackNumber === trackNumber)
  if (
    !track ||
    track.trackType !== TRACK_TYPE.SUBTITLE ||
    !(isTextSubtitleCodec(track.codecId) || track.codecId === 'S_HDMV/PGS')
  ) {
    throw new Error(translate('指定的轨道不是支持的字幕轨'))
  }
  if (![-1, 0, 3].includes(track.contentCompAlgo)) {
    throw new Error(
      translate('不支持的帧压缩算法 {{contentCompAlgo}}', {
        contentCompAlgo: track.contentCompAlgo,
      })
    )
  }
  const isAss = track.codecId === 'S_TEXT/ASS' || track.codecId === 'S_TEXT/SSA'
  const pgs = track.codecId === 'S_HDMV/PGS' ? new PgsDecoder() : null

  const pending: RawSubtitleFrame[] = []
  let srtIdx = 0
  let lastFlush = Date.now()
  let emittedChunks = 0
  /** ASS 源文本是否已经交付过首块（首块要带头部） */
  let sourceStarted = false

  const flush = async (): Promise<void> => {
    if (pending.length === 0) return
    const batch = pending.splice(0)
    for (const f of batch) f.data = await restoreSubtitleData(track, f.data)
    // 锚点乱序完成，先按时间排序再取下一帧作为结束时间
    if (batch.length > 1) {
      batch.sort((a, b) => a.timestampMs - b.timestampMs)
    }
    if (pgs) {
      const cues = batch.flatMap((f) => pgs.push(f.data, f.timestampMs))
      lastFlush = Date.now()
      if (cues.length) {
        emittedChunks++
        opts.onChunk({ text: '', format: 'srt', cues, bitmap: true })
      }
      return
    }
    const parts: string[] = []
    for (let i = 0; i < batch.length; i++) {
      const f = batch[i]!
      const nextTs = i + 1 < batch.length ? batch[i + 1]!.timestampMs : null
      const end =
        f.durationMs && f.durationMs > 0
          ? f.timestampMs + f.durationMs
          : (nextTs ?? f.timestampMs + 3000)
      if (isAss) {
        parts.push(assDialogueLine(utf8.decode(f.data), f.timestampMs, end))
      } else {
        const entry = srtEntry(++srtIdx, f, end)
        if (entry) parts.push(entry)
      }
    }
    // 每批自带头部供独立解析；同一 prologue 也用于 onSource 首块
    const prologue = isAss ? assScriptPrologue(assTrackHeader(track)) : ''
    const text = isAss ? `${prologue}${parts.join('\n')}\n` : parts.join('\n')
    // libass 需要整脚本：首块交头部，其余只交 Dialogue
    if (isAss && opts.onSource && parts.length > 0) {
      opts.onSource({
        text: (sourceStarted ? '' : prologue) + parts.join('\n') + '\n',
        first: !sourceStarted,
      })
      sourceStarted = true
    }
    lastFlush = Date.now()
    emittedChunks++
    opts.onChunk({ text, format: isAss ? 'ass' : 'srt' })
  }

  const finishPgs = () => {
    if (!pgs || durationSec == null) return
    const cues = pgs.finish(durationSec)
    if (cues.length) {
      emittedChunks++
      opts.onChunk({ text: '', format: 'srt', cues, bitmap: true })
    }
  }

  const maybeFlush = async (): Promise<void> => {
    if (
      pending.length >= STREAM_FLUSH_FRAMES ||
      (pending.length > 0 && Date.now() - lastFlush >= STREAM_FLUSH_INTERVAL_MS)
    ) {
      await flush()
    }
  }

  /** 全量流式路径（小文件 / 无 Cues / 大小未知）：顺序读 + 增量交付 */
  const streamFullScan = async (): Promise<void> => {
    const res = await fetch(url, { headers: opts.headers, signal: opts.signal })
    if (!res.ok)
      throw new Error(
        translate('提取失败：HTTP {{status}}', { status: res.status })
      )
    const reader = res.body?.getReader()
    if (!reader) throw new Error(translate('响应无数据流'))
    const demuxer = new MatroskaDemuxer({
      onFrame: (f: DemuxedFrame) => {
        if (f.trackNumber === trackNumber) {
          pending.push({
            timestampMs: f.timestampMs,
            durationMs: f.durationMs,
            data: f.data,
          })
        }
      },
    })
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        demuxer.append(value)
        await maybeFlush()
      }
    } finally {
      reader.cancel().catch(() => undefined)
    }
    await flush()
    finishPgs()
  }

  if (size == null || size <= FULL_STREAM_LIMIT) {
    await streamFullScan()
    if (emittedChunks === 0) throw new Error(translate('字幕轨为空'))
    return
  }

  const tailLen = Math.min(8 * 1024 * 1024, size)
  const rf = new RangeFetcher(url, opts)
  const tail = await rf.fetchRange(size - tailLen, tailLen)
  const anchors = parseCuesAnchors(tail, segmentDataStart, tsScaleMs)
  if (anchors.length === 0) {
    // 无 Cues 时回退全量流式，仍可边读边交付
    await streamFullScan()
    if (emittedChunks === 0) throw new Error(translate('字幕轨为空'))
    return
  }

  const total = anchors.length
  const trackMap = new Map([[trackNumber, track]])
  const scheduler = createAnchorScheduler(anchors)
  let done = 0
  let hardFail = 0

  const runWorker = async (): Promise<void> => {
    const w = new SparseWindow(rf, SPARSE_WINDOW)
    for (;;) {
      // abort 后立即退出，否则每个锚点都会抛无效请求错误
      if (opts.signal?.aborted) throw new Error(translate('提取已中止'))
      // PGS palettes/objects and clear sets depend on preceding packets.
      const pt = pgs ? null : (opts.getPriorityTime?.() ?? null)
      const priorityMs = pt != null && Number.isFinite(pt) ? pt * 1000 : null
      const i = scheduler.pick(priorityMs)
      if (i < 0) break
      const start = anchors[i]!.pos
      const next = i + 1 < total ? anchors[i + 1]!.pos : size
      const local: RawSubtitleFrame[] = []
      try {
        await walkAnchorSegment(
          w,
          start,
          next,
          trackMap,
          new Map([[trackNumber, local]]),
          tsScaleMs
        )
      } catch (err) {
        // abort 引起的失败不计数，直接终止 worker
        if (opts.signal?.aborted) throw err
        hardFail++
        if (hardFail > Math.ceil(total * SPARSE_MAX_FAIL_RATIO) + 2) throw err
        console.warn(
          `[mkv-embedded] 锚点区间 #${i} 解析失败，跳过：`,
          err instanceof Error ? err.message : err
        )
      }
      w.invalidate()
      // 乱序交付安全：flush 前按时间排序，渲染层按激活时间取 cue
      for (const f of local) pending.push(f)
      // 播放位置附近的锚点立即 flush，其余按批大小 / 时间间隔交付
      const nearPriority =
        priorityMs != null &&
        local.length > 0 &&
        Math.abs(anchors[i]!.timeMs - priorityMs) < 30000
      if (nearPriority) {
        await flush()
      } else {
        await maybeFlush()
      }
      done++
      opts.onProgress?.(Math.min(99, Math.round((done / total) * 100)))
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(pgs ? 1 : SPARSE_CONCURRENCY, total) }, () =>
      runWorker()
    )
  )
  await flush()
  finishPgs()
  opts.onProgress?.(100)
  if (emittedChunks === 0) throw new Error(translate('字幕轨为空'))
}
