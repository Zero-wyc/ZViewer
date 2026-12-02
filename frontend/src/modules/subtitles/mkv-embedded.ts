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
import type { ParsedCue } from '@/lib/subtitleParser'
import { PgsDecoder } from './pgs-decoder'
import { assDialogueLine, assScriptPrologue } from './ass-source'
import { t as translate } from '@/i18n'

/** 探测时最多预取的头部字节数（Tracks 元素必须在其中收齐） */
const PROBE_HEAD_BYTES = 4 * 1024 * 1024
/** 该大小以下走全量流式提取 */
const FULL_STREAM_LIMIT = 512 * 1024 * 1024
/** 并发 worker 数：同源 HTTP/1.1 最多 6 个连接且播放占用连接，过高会超时 */
const SPARSE_CONCURRENCY = 2
/**
 * 稀疏模式窗口大小（块链读取粒度）：需大于平均块间距，让连续块头共享缓存
 * Firefox 单请求开销高于 Chrome；64KB 可将请求数降到约 1/7
 */
const SPARSE_WINDOW = 64 * 1024
/** 稀疏模式允许的 Cluster 解析失败比例（超过则判整体失败） */
const SPARSE_MAX_FAIL_RATIO = 0.1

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

export interface MkvMediaInfo {
  /** 音轨编码列表（通用小写名，如 dts / ac3 / aac） */
  audioCodecs: string[]
  /** 可前端提取的文本字幕轨数量 */
  textSubtitleTracks: number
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

function positiveFileSize(size?: number): number | null {
  return size != null && Number.isFinite(size) && size > 0 ? size : null
}

/** 从文件首块字节解析 Segment 数据区起始偏移（未知长度同样适用） */
function parseSegmentDataStart(head: Uint8Array): number {
  // EBML Header: ID(1-4B) + Size VINT
  const e = parseElementHeader(head, 0)
  if (!e) throw new Error(translate('EBML 头解析失败'))
  let pos = e.end
  for (let guard = 0; guard < 16; guard++) {
    const el = parseElementHeader(head, pos)
    if (!el) break
    if (el.id === 0x18538067) {
      return el.dataStart
    }
    if (el.end < 0) break
    pos = el.end
  }
  throw new Error(translate('未找到 Segment 元素'))
}

interface ParsedElement {
  id: number
  size: number
  dataStart: number
  end: number // unknown size 时 -1
}

/** 在缓冲内解析元素头（ID + Size VINT）；数据不足返回 null */
function parseElementHeader(
  buf: Uint8Array,
  off: number
): ParsedElement | null {
  const idv = readVintBytes(buf, off, true)
  if (!idv) return null
  const szv = readVintBytes(buf, off + idv.length, false)
  if (!szv) return null
  const dataStart = off + idv.length + szv.length
  return {
    id: idv.value,
    size: szv.value,
    dataStart,
    end: szv.value >= 2 ** 56 ? -1 : dataStart + szv.value,
  }
}

/** VINT 解析：keepMarker=true 时按 ID 语义保留标记位 */
function readVintBytes(
  buf: Uint8Array,
  off: number,
  keepMarker: boolean
): { value: number; length: number } | null {
  if (off >= buf.length) return null
  const first = buf[off]!
  if (first === 0) return null
  let len = 1
  let mask = 0x80
  while (!(first & mask)) {
    len++
    mask >>= 1
    if (len > 8) return null
  }
  if (off + len > buf.length) return null
  let value = keepMarker ? first : first & (mask - 1)
  for (let i = 1; i < len; i++) value = value * 256 + buf[off + i]!
  return { value, length: len }
}

interface RawSubtitleFrame {
  timestampMs: number
  durationMs: number | null
  data: Uint8Array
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

/** Range 读取器（稀疏模式专用，要求服务器返回 206） */
class RangeFetcher {
  private url: string
  private opts: ExtractOptions

  constructor(url: string, opts: ExtractOptions) {
    this.url = url
    this.opts = opts
  }

  async fetchRange(start: number, len: number): Promise<Uint8Array> {
    // 偶发 5xx / 网络抖动重试一次
    let lastErr: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(this.url, {
          headers: {
            ...this.opts.headers,
            Range: `bytes=${start}-${start + len - 1}`,
          },
          signal: this.opts.signal,
        })
        if (res.status !== 206) {
          throw new Error(
            translate('服务器不支持 Range 请求（HTTP {{status}}）', {
              status: res.status,
            })
          )
        }
        return new Uint8Array(await res.arrayBuffer())
      } catch (err) {
        if (this.opts.signal?.aborted) throw err
        lastErr = err
        await new Promise((r) => setTimeout(r, 200))
      }
    }
    throw lastErr
  }
}

/** 块链读取窗口：缓存当前窗口，越界时按需拉取 */
class SparseWindow {
  private buf: Uint8Array | null = null
  private start = 0
  private rf: RangeFetcher
  private windowBytes: number

  constructor(rf: RangeFetcher, windowBytes: number) {
    this.rf = rf
    this.windowBytes = windowBytes
  }

  /** 读取 [pos, pos+len) 的字节（窗口命中时零拷贝切片） */
  async read(pos: number, len: number): Promise<Uint8Array> {
    if (
      this.buf &&
      pos >= this.start &&
      pos + len <= this.start + this.buf.length
    ) {
      return this.buf.subarray(pos - this.start, pos - this.start + len)
    }
    const wlen = Math.max(len, this.windowBytes)
    this.buf = await this.rf.fetchRange(pos, wlen)
    this.start = pos
    return this.buf.subarray(0, len)
  }

  invalidate(): void {
    this.buf = null
  }
}

async function sparseReadVint(
  w: SparseWindow,
  pos: number
): Promise<{ value: number; length: number }> {
  const first = (await w.read(pos, 1))[0]!
  if (first === 0)
    throw new Error(
      translate('块链解析错误 @{{pos}}：VINT 首字节为 0', { pos })
    )
  let len = 1
  let mask = 0x80
  while (!(first & mask)) {
    len++
    mask >>= 1
    if (len > 8)
      throw new Error(translate('块链解析错误 @{{pos}}：VINT 超长', { pos }))
  }
  const bytes = await w.read(pos, len)
  let value = first & (mask - 1)
  for (let i = 1; i < len; i++) value = value * 256 + bytes[i]!
  return { value, length: len }
}

async function sparseReadElemId(
  w: SparseWindow,
  pos: number
): Promise<{ id: number; length: number }> {
  const first = (await w.read(pos, 1))[0]!
  if (first === 0)
    throw new Error(
      translate('块链解析错误 @{{pos}}：元素 ID 首字节为 0', { pos })
    )
  let len = 1
  let mask = 0x80
  while (!(first & mask)) {
    len++
    mask >>= 1
    if (len > 4)
      throw new Error(translate('块链解析错误 @{{pos}}：元素 ID 超长', { pos }))
  }
  const bytes = await w.read(pos, len)
  let id = first
  for (let i = 1; i < len; i++) id = id * 256 + bytes[i]!
  return { id, length: len }
}

async function sparseReadUint(
  w: SparseWindow,
  pos: number,
  len: number
): Promise<number> {
  const bytes = await w.read(pos, len)
  let v = 0
  for (let i = 0; i < len; i++) v = v * 256 + bytes[i]!
  return v
}

/** 稀疏提取主流程：Cues 锚点分段，并行顺序块链遍历（seek 感知调度） */
async function extractSparse(
  url: string,
  trackMap: Map<number, DemuxedTrack>,
  size: number,
  segmentDataStart: number,
  tsScaleMs: number,
  opts: ExtractOptions
): Promise<Map<number, RawSubtitleFrame[]>> {
  // 尾部解析 Cues 得到 Cluster 锚点（含时间戳）
  const tailLen = Math.min(8 * 1024 * 1024, size)
  const rf = new RangeFetcher(url, opts)
  const tail = await rf.fetchRange(size - tailLen, tailLen)
  const anchors = parseCuesAnchors(tail, segmentDataStart, tsScaleMs)
  if (anchors.length === 0) {
    throw new Error(translate('MKV 无 Cues 索引，无法稀疏提取'))
  }

  const framesByTrack = new Map<number, RawSubtitleFrame[]>()
  for (const n of trackMap.keys()) framesByTrack.set(n, [])
  const failList: number[] = []
  const scheduler = createAnchorScheduler(anchors)
  let done = 0
  const total = anchors.length

  const runWorker = async (): Promise<void> => {
    const w = new SparseWindow(rf, SPARSE_WINDOW)
    for (;;) {
      // abort 后立即退出，否则每个锚点都会抛无效请求错误
      if (opts.signal?.aborted) throw new Error(translate('提取已中止'))
      const pt = opts.getPriorityTime?.() ?? null
      const i = scheduler.pick(
        pt != null && Number.isFinite(pt) ? pt * 1000 : null
      )
      if (i < 0) break
      const start = anchors[i]!.pos
      const next = i + 1 < total ? anchors[i + 1]!.pos : size
      try {
        await walkAnchorSegment(
          w,
          start,
          next,
          trackMap,
          framesByTrack,
          tsScaleMs
        )
      } catch (err) {
        // abort 引起的失败不计数
        if (opts.signal?.aborted) throw err
        failList.push(i)
        if (failList.length > Math.ceil(total * SPARSE_MAX_FAIL_RATIO) + 2) {
          throw err
        }
        console.warn(
          `[mkv-embedded] 锚点区间 #${i} 解析失败，跳过：`,
          err instanceof Error ? err.message : err
        )
      }
      w.invalidate()
      done++
      opts.onProgress?.(Math.min(99, Math.round((done / total) * 100)))
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(SPARSE_CONCURRENCY, total) }, () =>
      runWorker()
    )
  )
  opts.onProgress?.(100)
  // 乱序完成后按时间戳重排
  for (const list of framesByTrack.values()) {
    list.sort((a, b) => a.timestampMs - b.timestampMs)
  }
  return framesByTrack
}

/**
 * 顺序遍历锚点区间 [segStart, segEnd)：Cues 不保证覆盖全部 Cluster，按元素 size 链前进避免漏帧
 * 锚点仅作并行分段边界；音视频负载按字节算术跳过
 */
async function walkAnchorSegment(
  w: SparseWindow,
  segStart: number,
  segEnd: number,
  trackMap: Map<number, DemuxedTrack>,
  framesByTrack: Map<number, RawSubtitleFrame[]>,
  tsScaleMs: number
): Promise<void> {
  let cur = segStart
  for (;;) {
    if (cur >= segEnd - 4) return
    const id = await sparseReadElemId(w, cur)
    const sz = await sparseReadVint(w, cur + id.length)
    const dataStart = cur + id.length + sz.length
    // unknown size 按区间终点处理
    const elSize = sz.value >= 2 ** 56 ? segEnd - dataStart : sz.value
    if (elSize <= 0)
      throw new Error(
        translate('@{{cur}} 元素尺寸异常（size={{elSize}}）', { cur, elSize })
      )
    if (id.id === 0x1f43b675) {
      // Cluster 块链收集，边界传 Cluster 结束位置
      await walkClusterIntoAsync(
        w,
        cur,
        dataStart + elSize,
        trackMap,
        framesByTrack,
        tsScaleMs
      )
    }
    cur = dataStart + elSize
  }
}

/** 遍历 Cluster 块链：只读块头，非目标轨负载按大小跳过 */
async function walkClusterIntoAsync(
  w: SparseWindow,
  clusterStart: number,
  nextBoundary: number,
  trackMap: Map<number, DemuxedTrack>,
  framesByTrack: Map<number, RawSubtitleFrame[]>,
  tsScaleMs: number
): Promise<void> {
  const id = await sparseReadElemId(w, clusterStart)
  if (id.id !== 0x1f43b675) {
    throw new Error(
      translate('@{{clusterStart}} 不是 Cluster 元素（0x{{value}}）', {
        clusterStart,
        value: id.id.toString(16),
      })
    )
  }
  const sz = await sparseReadVint(w, clusterStart + id.length)
  const unknownSize = sz.value >= 2 ** 56
  const clusterEnd = unknownSize
    ? nextBoundary
    : clusterStart + id.length + sz.length + sz.value
  let cur = clusterStart + id.length + sz.length

  // 块区前先找 Timecode(0xE7)，其余子元素跳过
  let clusterTimecode = 0
  while (cur < clusterEnd - 4) {
    const elId = await sparseReadElemId(w, cur)
    const elSz = await sparseReadVint(w, cur + elId.length)
    if (elId.id === 0xe7) {
      clusterTimecode = await sparseReadUint(
        w,
        cur + elId.length + elSz.length,
        elSz.value
      )
      cur = cur + elId.length + elSz.length + elSz.value
      continue
    }
    if (elId.id === 0xa3 || elId.id === 0xa0) break // 已到块区
    if (elSz.value >= 2 ** 56) break
    cur = cur + elId.length + elSz.length + elSz.value
  }

  while (cur < clusterEnd - 4 && cur < nextBoundary - 4) {
    const elId = await sparseReadElemId(w, cur)
    const elSz = await sparseReadVint(w, cur + elId.length)
    const dataStart = cur + elId.length + elSz.length
    const elSize = elSz.value >= 2 ** 56 ? nextBoundary - dataStart : elSz.value
    if (elSize < 0) break
    const nextCur = dataStart + elSize
    if (nextCur <= cur) break // 解析异常时避免死循环

    if (elId.id === 0xa3) {
      await parseSparseBlock(
        w,
        dataStart,
        elSize,
        clusterTimecode,
        null,
        trackMap,
        framesByTrack,
        tsScaleMs
      )
    } else if (elId.id === 0xa0) {
      // BlockGroup：内含 Block(0xA1) + 可选 BlockDuration(0x9B)
      const groupEnd = dataStart + elSize
      let q = dataStart
      let blockPos = -1
      let blockSize = 0
      let durationMs: number | null = null
      while (q < groupEnd - 4) {
        const bId = await sparseReadElemId(w, q)
        const bSz = await sparseReadVint(w, q + bId.length)
        const bData = q + bId.length + bSz.length
        if (bSz.value >= 2 ** 56) break
        if (bId.id === 0xa1) {
          blockPos = bData
          blockSize = bSz.value
        } else if (bId.id === 0x9b) {
          durationMs = (await sparseReadUint(w, bData, bSz.value)) * tsScaleMs
        }
        q = bData + bSz.value
      }
      if (blockPos >= 0) {
        await parseSparseBlock(
          w,
          blockPos,
          blockSize,
          clusterTimecode,
          durationMs,
          trackMap,
          framesByTrack,
          tsScaleMs
        )
      }
    }
    cur = nextCur
  }
}

/**
 * 块帧头：TrackNumber(VINT) + 相对时间戳(int16 BE 有符号) + Flags(uint8) + 负载
 * 非目标轨只读头部，目标轨读负载
 */
async function parseSparseBlock(
  w: SparseWindow,
  dataStart: number,
  payloadTotal: number,
  clusterTimecode: number,
  durationMs: number | null,
  trackMap: Map<number, DemuxedTrack>,
  framesByTrack: Map<number, RawSubtitleFrame[]>,
  tsScaleMs: number
): Promise<void> {
  const trackVint = await sparseReadVint(w, dataStart)
  if (trackVint.value === 0)
    throw new Error(translate('@{{dataStart}} 块轨道号为 0', { dataStart }))
  // 相对时间戳为有符号 int16（跨 Cluster 预读可为负）
  const relRaw = await sparseReadUint(w, dataStart + trackVint.length, 2)
  const rel = relRaw >= 0x8000 ? relRaw - 0x10000 : relRaw
  const flags = await sparseReadUint(w, dataStart + trackVint.length + 2, 1)
  const frameHeaderLen = trackVint.length + 3
  const payloadLen = payloadTotal - frameHeaderLen
  if (payloadLen < 0)
    throw new Error(translate('@{{dataStart}} 块长度异常', { dataStart }))

  if (!trackMap.has(trackVint.value)) return // 非目标轨：算术跳过
  const lacing = (flags & 0x06) >> 1
  if (lacing !== 0) {
    console.warn(
      `[mkv-embedded] 字幕块使用 lacing（不支持），跳过 @${dataStart}`
    )
    return
  }
  const data = await w.read(dataStart + frameHeaderLen, payloadLen)
  framesByTrack.get(trackVint.value)!.push({
    timestampMs: (clusterTimecode + rel) * tsScaleMs,
    durationMs,
    data: data.slice(), // 脱离窗口缓冲
  })
}

/** Cues 锚点：Cluster 绝对位置 + 该 CuePoint 时间戳（ms） */
interface CueAnchor {
  pos: number
  timeMs: number
}

/** 解析尾部 Cues：按 pos 升序去重的 Cluster 锚点，含 CueTime 时间戳 */
function parseCuesAnchors(
  tail: Uint8Array,
  segmentDataStart: number,
  tsScaleMs: number
): CueAnchor[] {
  // 扫描 Cues 元素 ID（1C 53 BB 6B）
  let cuesOff = -1
  for (let i = 0; i < tail.length - 12; i++) {
    if (
      tail[i] === 0x1c &&
      tail[i + 1] === 0x53 &&
      tail[i + 2] === 0xbb &&
      tail[i + 3] === 0x6b
    ) {
      const szv = readVintBytes(tail, i + 4, false)
      if (
        szv &&
        szv.value > 0 &&
        szv.value <= tail.length - i - 4 - szv.length
      ) {
        cuesOff = i
        break
      }
    }
  }
  if (cuesOff < 0) return []
  const szv = readVintBytes(tail, cuesOff + 4, false)!
  const cuesEnd = cuesOff + 4 + szv.length + szv.value

  const anchors: CueAnchor[] = []
  let pos = cuesOff + 4 + szv.length
  while (pos < cuesEnd - 4) {
    const el = parseElementHeader(tail, pos)
    if (!el || el.end < 0) break
    if (el.id === 0xbb) {
      // CuePoint：含 CueTime(0xB3) / CueTrackPositions(0xB7)；子元素顺序不保证
      let q = el.dataStart
      let cueTime: number | null = null
      const positions: number[] = []
      while (q < el.end - 4) {
        const child = parseElementHeader(tail, q)
        if (!child || child.end < 0 || child.end > el.end) break
        if (child.id === 0xb3) {
          let v = 0
          for (let i = 0; i < child.size; i++)
            v = v * 256 + tail[child.dataStart + i]!
          cueTime = v * tsScaleMs
        } else if (child.id === 0xb7) {
          // CueTrackPositions：内含 CueClusterPosition(0xF1)
          let r = child.dataStart
          while (r < child.end - 4) {
            const g = parseElementHeader(tail, r)
            if (!g || g.end < 0 || g.end > child.end) break
            if (g.id === 0xf1 && g.size <= 8) {
              let v = 0
              for (let i = 0; i < g.size; i++)
                v = v * 256 + tail[g.dataStart + i]!
              positions.push(segmentDataStart + v)
            }
            r = g.end
          }
        }
        q = child.end
      }
      for (const p of positions) anchors.push({ pos: p, timeMs: cueTime ?? 0 })
    }
    pos = el.end
  }
  const seen = new Set<number>()
  const out: CueAnchor[] = []
  for (const a of [...anchors].sort((a, b) => a.pos - b.pos)) {
    if (seen.has(a.pos)) continue
    seen.add(a.pos)
    out.push(a)
  }
  return out
}

/** 锚点调度：有播放时间时优先取最近的未处理锚点，否则按文件顺序推进 */
function createAnchorScheduler(anchors: CueAnchor[]): {
  pick: (priorityTimeMs: number | null) => number
  remaining: () => number
} {
  const total = anchors.length
  const processed = new Uint8Array(total)
  let remainingCount = total
  let seqCursor = 0
  const pick = (priorityTimeMs: number | null): number => {
    if (priorityTimeMs != null && Number.isFinite(priorityTimeMs)) {
      let best = -1
      let bestDist = Infinity
      for (let i = 0; i < total; i++) {
        if (processed[i]) continue
        const d = Math.abs(anchors[i]!.timeMs - priorityTimeMs)
        if (d < bestDist) {
          bestDist = d
          best = i
        }
      }
      if (best >= 0) {
        processed[best] = 1
        remainingCount--
        return best
      }
      return -1
    }
    while (seqCursor < total && processed[seqCursor]) seqCursor++
    if (seqCursor >= total) return -1
    processed[seqCursor] = 1
    remainingCount--
    return seqCursor
  }
  return { pick, remaining: () => remainingCount }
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

/** 流式批大小（帧数） */
const STREAM_FLUSH_FRAMES = 2000
/** 流式 flush 时间上限：未达批大小时超过该间隔强制交付 */
const STREAM_FLUSH_INTERVAL_MS = 3000

/** 单帧 → SRT 条目（空文本返回空串） */
function srtEntry(idx: number, f: RawSubtitleFrame, endMs: number): string {
  const text = utf8.decode(f.data).trim()
  if (!text) return ''
  return `${idx}\n${msToSrtTime(f.timestampMs)} --> ${msToSrtTime(endMs)}\n${text}\n`
}

/** ASS 轨道头（codecPrivate 或内置默认） */
function assTrackHeader(track: DemuxedTrack): string {
  return track.codecPrivate && track.codecPrivate.byteLength > 0
    ? utf8.decode(track.codecPrivate).replace(/\r\n/g, '\n').replace(/\s+$/, '')
    : '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,16,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1'
}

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

/** 帧显示区间：显式 BlockDuration 优先，否则延续到下一帧出现 */
function frameEndMs(frames: RawSubtitleFrame[], i: number): number {
  const f = frames[i]!
  if (f.durationMs && f.durationMs > 0) return f.timestampMs + f.durationMs
  const next = frames[i + 1]
  if (next) return next.timestampMs
  return f.timestampMs + 3000 // 末帧显示 3s
}

function msToSrtTime(ms: number): string {
  const cs = Math.floor(ms / 10) % 100
  const s = Math.floor(ms / 1000) % 60
  const m = Math.floor(ms / 60000) % 60
  const h = Math.floor(ms / 3600000)
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad2(cs)}`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

const utf8 = new TextDecoder('utf-8')

/** S_TEXT/UTF8 → SRT：帧即条目文本（可能多行） */
function assembleSrt(frames: RawSubtitleFrame[]): string {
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
function assembleAss(track: DemuxedTrack, frames: RawSubtitleFrame[]): string {
  const lines: string[] = [assScriptPrologue(assTrackHeader(track)).trimEnd()]
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    lines.push(
      assDialogueLine(utf8.decode(f.data), f.timestampMs, frameEndMs(frames, i))
    )
  }
  return lines.join('\n') + '\n'
}
