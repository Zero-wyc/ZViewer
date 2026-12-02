/**
 * 稀疏 Range 提取引擎：按 Cues 锚点分段的块链遍历，只读块头、负载按字节跳过
 * 每条锚点独立 Range 读取，seek 后优先取播放位置附近的锚点
 */
import type { DemuxedTrack } from '@/lib/mkv/matroska-demuxer'
import { parseElementHeader, readVintBytes } from '@/lib/mkv/ebml-parse'
import type { ExtractOptions, RawSubtitleFrame } from './mkv-types'
import { t as translate } from '@/i18n'

/** 并发 worker 数：同源 HTTP/1.1 最多 6 个连接且播放占用连接，过高会超时 */
export const SPARSE_CONCURRENCY = 2
/**
 * 稀疏模式窗口大小（块链读取粒度）：需大于平均块间距，让连续块头共享缓存
 * Firefox 单请求开销高于 Chrome；64KB 可将请求数降到约 1/7
 */
export const SPARSE_WINDOW = 64 * 1024
/** 稀疏模式允许的 Cluster 解析失败比例（超过则判整体失败） */
export const SPARSE_MAX_FAIL_RATIO = 0.1

/** Range 读取器（稀疏模式专用，要求服务器返回 206） */
export class RangeFetcher {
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
export class SparseWindow {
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
export async function extractSparse(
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
export async function walkAnchorSegment(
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
export function parseCuesAnchors(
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
export function createAnchorScheduler(anchors: CueAnchor[]): {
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
