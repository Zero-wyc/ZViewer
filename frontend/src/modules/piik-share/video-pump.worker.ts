import { t } from '@/i18n'
/**
 * 原生画面解码线程：壳推过来的帧在这里变成 VideoFrame，直接写进
 * MediaStreamTrackGenerator 的 writable，不再经过页面主线程。
 *
 * 帧有三种（8 字节小端帧头 + 负载，见 desktop/internal/screencap/frame_wire_windows_amd64.go）：
 *   1 JPEG：老路径 / 回退路径，要解码
 *   2 I420：未压缩平面，直接包成 VideoFrame
 *   3 NV12：壳用 D3D11 视频处理器在 GPU 上转换出来的主路径（Y 平面 + 交错 UV）
 *
 * 主线程每帧只做一次 postMessage（缓冲是转移的，不拷贝），所以房间页面滚动、
 * 点按钮、鼠标移动都不会被解码卡住。
 *
 * 消息：
 *   收 {type:'start', maxWidth, writable}
 *   收 {type:'frame', buffer, timestamp, format, header, width, height}
 *   收 {type:'stop'}
 *   发 {type:'first-frame', width, height}
 *   发 {type:'error', message}
 */
/// <reference lib="webworker" />

type Writer = WritableStreamDefaultWriter<VideoFrame>

const FRAME_WIRE_HEADER = 8
const FRAME_FORMAT_JPEG = 1
const FRAME_FORMAT_I420 = 2
const FRAME_FORMAT_NV12 = 3

let writer: Writer | null = null
let maxWidth = 0
let lastTimestamp = 0
let pending: {
  buffer: ArrayBuffer
  timestamp: number
  format: number
  /** 负载前的帧头长度：新壳是 8，老壳的裸 JPEG 是 0。 */
  header: number
  width: number
  height: number
} | null = null
let busy = false
let stopped = false
let firstFrameSent = false
let knownSize = { width: 0, height: 0 }

function targetSize(width: number, height: number) {
  if (!maxWidth || maxWidth <= 0 || width <= maxWidth) return { width, height }
  const scale = maxWidth / width
  return {
    width: Math.max(2, Math.floor((width * scale) / 2) * 2),
    height: Math.max(2, Math.floor((height * scale) / 2) * 2),
  }
}

/** timestamp 必须严格递增，否则解码器会把这一帧丢掉。 */
function nextTimestamp(ms: number): number {
  const timestamp = Math.max(lastTimestamp + 1, Math.round(ms * 1000))
  lastTimestamp = timestamp
  return timestamp
}

async function decode(
  buffer: ArrayBuffer,
  header: number
): Promise<ImageBitmap | null> {
  // 跳过帧头：新壳从第 8 个字节开始，老壳的裸 JPEG 从 0 开始。
  const blob = new Blob([new Uint8Array(buffer, header)], {
    type: 'image/jpeg',
  })
  if (!knownSize.width) {
    // 第一帧决定尺寸：超过分辨率档上限时等比缩小，宽高取偶数给编码器。
    const raw = await createImageBitmap(blob)
    const scaled = targetSize(raw.width, raw.height)
    if (scaled.width === raw.width && scaled.height === raw.height) {
      knownSize = scaled
      return raw
    }
    const shrunk = await createImageBitmap(raw, {
      resizeWidth: scaled.width,
      resizeHeight: scaled.height,
      resizeQuality: 'high',
    })
    raw.close()
    knownSize = scaled
    return shrunk
  }
  return createImageBitmap(blob, {
    resizeWidth: knownSize.width,
    resizeHeight: knownSize.height,
    resizeQuality: 'low',
  })
}

/** I420 主路径：零解码，缓冲直接当平面数据用。 */
async function writeI420(job: {
  buffer: ArrayBuffer
  timestamp: number
  width: number
  height: number
}) {
  const width = job.width & ~1
  const height = job.height & ~1
  if (width < 2 || height < 2) {
    throw new Error(t('I420 帧尺寸无效：') + job.width + 'x' + job.height)
  }
  const expected = (width * height * 3) / 2
  if (job.buffer.byteLength < FRAME_WIRE_HEADER + expected) {
    throw new Error(
      t('I420 帧数据不完整：需要 ') +
        expected +
        t('，实际 ') +
        (job.buffer.byteLength - FRAME_WIRE_HEADER)
    )
  }
  const planes = new Uint8Array(job.buffer, FRAME_WIRE_HEADER, expected)
  const frame = new VideoFrame(planes, {
    format: 'I420',
    codedWidth: width,
    codedHeight: height,
    timestamp: nextTimestamp(job.timestamp),
  })
  knownSize = { width, height }
  try {
    await writer?.write(frame)
  } finally {
    frame.close()
  }
}

/**
 * NV12 主路径：GPU 已经做完缩放和色彩转换，这里只把两个平面写成 VideoFrame。
 * Chromium 的 VideoFrame 直接吃 NV12；个别版本不认这个格式，就退化成
 * NV12→I420 的纯拷贝（比在壳里用 CPU 转整帧便宜得多，而且只影响老版本）。
 */
let nv12Unsupported = false
let i420Scratch: Uint8Array | null = null

function nv12ToI420(
  src: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const ySize = width * height
  const size = ySize + ySize / 2
  if (!i420Scratch || i420Scratch.byteLength !== size)
    i420Scratch = new Uint8Array(size)
  const dst = i420Scratch
  dst.set(src.subarray(0, ySize), 0)
  // NV12 的 UV 是交错的（U0 V0 U1 V1…），I420 要求 U 平面和 V 平面分开。
  let u = ySize
  let v = ySize + ySize / 4
  for (let i = ySize; i < size; i += 2) {
    dst[u++] = src[i]
    dst[v++] = src[i + 1]
  }
  return dst
}

async function writeNV12(job: {
  buffer: ArrayBuffer
  timestamp: number
  width: number
  height: number
}) {
  const width = job.width & ~1
  const height = job.height & ~1
  if (width < 2 || height < 2) {
    throw new Error(t('NV12 帧尺寸无效：') + job.width + 'x' + job.height)
  }
  const ySize = width * height
  const expected = (ySize * 3) / 2
  if (job.buffer.byteLength < FRAME_WIRE_HEADER + expected) {
    throw new Error(
      t('NV12 帧数据不完整：需要 ') +
        expected +
        t('，实际 ') +
        (job.buffer.byteLength - FRAME_WIRE_HEADER)
    )
  }
  const planes = new Uint8Array(job.buffer, FRAME_WIRE_HEADER, expected)
  const timestamp = nextTimestamp(job.timestamp)
  let frame: VideoFrame
  if (nv12Unsupported) {
    frame = new VideoFrame(nv12ToI420(planes, width, height), {
      format: 'I420',
      codedWidth: width,
      codedHeight: height,
      timestamp,
    })
  } else {
    try {
      frame = new VideoFrame(planes, {
        format: 'NV12',
        codedWidth: width,
        codedHeight: height,
        layout: [
          { offset: 0, stride: width },
          { offset: ySize, stride: width },
        ],
        timestamp,
      })
    } catch (error) {
      nv12Unsupported = true
      console.warn(
        '[share] NV12 VideoFrame unsupported, falling back to I420 copy:',
        error
      )
      frame = new VideoFrame(nv12ToI420(planes, width, height), {
        format: 'I420',
        codedWidth: width,
        codedHeight: height,
        timestamp,
      })
    }
  }
  knownSize = { width, height }
  try {
    await writer?.write(frame)
  } finally {
    frame.close()
  }
}

async function writeJPEG(job: {
  buffer: ArrayBuffer
  timestamp: number
  header: number
}) {
  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await decode(job.buffer, job.header)
    if (stopped || !writer || !bitmap) return
    const frame = new VideoFrame(bitmap, {
      timestamp: nextTimestamp(job.timestamp),
    })
    try {
      await writer.write(frame)
    } finally {
      frame.close()
    }
  } finally {
    bitmap?.close()
  }
}

async function pump() {
  if (busy || stopped) return
  busy = true
  try {
    while (!stopped && pending && writer) {
      const job = pending
      pending = null
      try {
        if (job.format === FRAME_FORMAT_I420) await writeI420(job)
        else if (job.format === FRAME_FORMAT_NV12) await writeNV12(job)
        else await writeJPEG(job)
        if (stopped) break
        if (!firstFrameSent) {
          firstFrameSent = true
          // 带上格式：壳走 GPU（NV12）还是 CPU（I420）在这里一眼能看出。
          self.postMessage({
            type: 'first-frame',
            ...knownSize,
            format: job.format,
          })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        self.postMessage({ type: 'error', message })
      }
    }
  } finally {
    busy = false
  }
}

self.onmessage = (event: MessageEvent) => {
  const data = event.data as
    | { type: 'start'; maxWidth?: number; writable: WritableStream<VideoFrame> }
    | {
        type: 'frame'
        buffer: ArrayBuffer
        timestamp: number
        format?: number
        header?: number
        width?: number
        height?: number
      }
    | { type: 'stop' }
    | null
  if (!data || typeof data !== 'object') return
  if (data.type === 'start') {
    // 主线程转移过来的是整个 WritableStream，writer 在本线程建。
    writer = data.writable.getWriter()
    maxWidth = Number(data.maxWidth) || 0
    return
  }
  if (data.type === 'stop') {
    stopped = true
    pending = null
    const closing = writer
    writer = null
    void closing?.close().catch(() => undefined)
    return
  }
  if (data.type === 'frame') {
    if (stopped || !writer) return
    // 只保留最新一帧：解码跟不上时，中间的帧没有价值。
    pending = {
      buffer: data.buffer,
      timestamp: data.timestamp,
      format: data.format ?? FRAME_FORMAT_JPEG,
      header: data.header ?? FRAME_WIRE_HEADER,
      width: data.width ?? 0,
      height: data.height ?? 0,
    }
    void pump()
  }
}
