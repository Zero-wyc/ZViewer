/**
 * 桌面壳原生画面采集：壳里的 Go 侧按 8 字节帧头 + 负载推屏幕/窗口画面
 * （未压缩 I420/NV12，老壳或回退路径是 JPEG），经 WebSocket 送到页面。
 * 新浏览器把负载交给 worker 包成 VideoFrame、写进 MediaStreamTrackGenerator；
 * 没有 TrackGenerator 的旧环境退回 canvas captureStream（只认 JPEG）。
 *
 * 协议（父窗口是 wails.localhost，子页面是 127.0.0.1:3333）：
 *   申请：parent.postMessage({type:'zv-room-capture',action:'open',request:{kind}}, origin, [port])
 *   回：  {type:'video-ready', wsUrl, kind} / {type:'video-error', message, code?}
 *   结束：{type:'stop'}
 *
 * 帧管线只认「最新一帧」：同一时刻最多一个 VideoFrame 在处理，下一帧到了
 * 就先丢。壳按采集帧率逐帧推，页面这边排队只会把延迟越积越长。
 *
 * 带 request.params/options 时壳直接按页面里的「捕获设置」开采集，不再弹它自己的确认框；
 * 参数不合法时壳才会退回去弹框，所以这里传的永远是校验过的值。
 */
import type {
  CaptureOptions,
  CaptureProfileLike,
  CaptureVideoParams,
} from './capture-prefs'
import { t } from '@/i18n'

/** 画面请求的附加参数：来源（壳直接用）与采集参数。 */
export interface NativeCaptureRequest {
  params: CaptureVideoParams
  options: CaptureOptions
}

/** 原生画面句柄：stream 是 TrackGenerator（或 canvas）出来的视频流，stop 幂等。 */
export interface NativeDisplayHandle {
  stream: MediaStream
  stop: () => void
}

/** 用户在壳里选屏幕/窗口的时间；超时按失败处理（调用方可以回退系统选择器）。 */
export const NATIVE_CAPTURE_TIMEOUT_MS = 20_000
/** 壳回了 wsUrl 之后等首帧的死线；壳已经在推流，正常只要几十毫秒。
 *  壳自己也会在 2.5 秒没首帧时回一条 capture-error，这里只做兜底。 */
export const NATIVE_FIRST_FRAME_TIMEOUT_MS = 6_000
/** 壳的对话框已经打开、等用户选择时的上限（只防永久悬空，不催人）。 */
export const NATIVE_SELECT_TIMEOUT_MS = 300_000
/** canvas captureStream 的默认采样上限；壳推多少由它自己决定。 */
const CAPTURE_FRAME_RATE = 30
/** 壳愿意给到的最高帧率（见 源码/desktop/capture_stream.go 的 captureMaxFPS）。 */
const MAX_FRAME_RATE = 60

/** 页面要求的 fps 决定画布采样率：高于 30 的档位必须让 captureStream 跟上。 */
function requestedFrameRate(options: NativeCaptureRequest['options']): number {
  const raw = Number(options?.fps)
  if (!Number.isFinite(raw) || raw <= 0) return CAPTURE_FRAME_RATE
  return Math.min(MAX_FRAME_RATE, Math.max(1, Math.round(raw)))
}
const SHELL_ORIGIN = /^https?:\/\/wails\.localhost$/
/** 壳给内嵌窗口起的名字，以及它在地址上加的标记（见 源码/desktop/ui/app.js）。 */
const SHELL_FRAME_NAME = 'zvdesktop-shell'
const SHELL_MARK_PARAM = 'zv_shell'
/** 诊断用的构建标识：页面日志里看到它就知道跑的是哪一版前端。 */
export const DESKTOP_BRIDGE_BUILD = '2026-12-08T21:45'

console.info('[share] desktop bridge build', DESKTOP_BRIDGE_BUILD)

/** 桌面壳内嵌页面的 origin；不在壳里（或不是 wails.localhost 的直接子页）返回 null。 */
export function desktopShellOrigin(): string | null {
  // 顶层页面一定不是壳里那个内嵌页。壳给 iframe 地址挂的 zv_shell 标记会跟着
  // 「在浏览器打开」一起带出去，只看标记的话浏览器里也会误判成壳、进而走原生采集。
  const framed = (() => {
    try {
      return window.top !== window.self
    } catch {
      // 跨域访问 top 被拒，说明确实在 iframe 里
      return true
    }
  })()
  if (!framed) return null
  const candidates: string[] = []
  const ancestors = location.ancestorOrigins
  if (ancestors && ancestors.length) candidates.push(ancestors[0])
  // ancestorOrigins 在少数内嵌环境里是空的，此时 referrer 就是父页面的地址。
  if (document.referrer) {
    try {
      candidates.push(new URL(document.referrer).origin)
    } catch {
      // referrer 不是合法 URL，忽略
    }
  }
  for (const candidate of candidates) {
    if (candidate && SHELL_ORIGIN.test(candidate)) return candidate
  }
  // referrer 被壳的 no-referrer 掐断、ancestorOrigins 为空时靠壳留下的标记认亲。
  // 这时拿不到父页面 origin，只能用 '*' 当投递目标：壳自己会校验 e.origin 与
  // MessagePort，回复也走这条私有端口，所以这里不会变成任意页面都能调用的口子。
  const marked =
    window.name === SHELL_FRAME_NAME ||
    new URLSearchParams(location.search).has(SHELL_MARK_PARAM)
  return marked ? '*' : null
}

/** 用户在壳里主动取消（点了取消/关了选窗口对话框）：调用方不该再弹系统选择器。 */
export class NativeCaptureCancelledError extends Error {
  constructor(message = t('画面采集已取消')) {
    super(message)
    this.name = 'NativeCaptureCancelledError'
  }
}

/** 错误是不是「用户取消」；只有这种失败不再回退 getDisplayMedia。 */
export function isNativeCaptureCancelled(error: unknown): boolean {
  return error instanceof NativeCaptureCancelledError
}

/**
 * 壳明确告诉我们「这个目标采不到画面」时的错误。
 *
 * 与普通失败不同：这时候回退 getDisplayMedia 只会弹出系统选择器，让用户以为
 * 自己选错了东西（而且壳里没有真正的「系统选择器」体验）。所以直接把原因
 * 显示出来；想要系统选择器的人可以在捕获设置里显式选它。
 */
export class NativeCaptureFailedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NativeCaptureFailedError'
  }
}

/** 失败是否来自壳的明确报告（不要再回退系统选择器）。 */
export function isNativeCaptureFailed(error: unknown): boolean {
  return error instanceof NativeCaptureFailedError
}

/** 只有实现了 captureStream 的画布能当采集源（OffscreenCanvas 目前没有这个方法）。 */
function isCaptureCanvas(
  canvas: OffscreenCanvas | HTMLCanvasElement
): canvas is HTMLCanvasElement {
  return (
    typeof (canvas as Partial<HTMLCanvasElement>).captureStream === 'function'
  )
}

/**
 * 壳推帧的 8 字节帧头：0 版本、1 格式、2..3 宽、4..5 高。
 * 与 desktop/internal/screencap/frame_wire_windows_amd64.go 一一对应。
 */
type FrameWire = { format: number; width: number; height: number }

const FRAME_WIRE_HEADER = 8
const FRAME_FORMAT_JPEG = 1
const FRAME_FORMAT_I420 = 2
const FRAME_FORMAT_NV12 = 3

/** 解析帧头；返回 null 表示这是老壳推来的裸 JPEG（整块就是图像）。 */
function parseFrameWire(buffer: ArrayBuffer): FrameWire | null {
  if (buffer.byteLength <= FRAME_WIRE_HEADER) return null
  const view = new DataView(buffer)
  if (view.getUint8(0) !== 1) return null
  const format = view.getUint8(1)
  if (
    format !== FRAME_FORMAT_JPEG &&
    format !== FRAME_FORMAT_I420 &&
    format !== FRAME_FORMAT_NV12
  ) {
    return null
  }
  return {
    format,
    width: view.getUint16(2, true),
    height: view.getUint16(4, true),
  }
}

/** 只要 drawImage 一个方法：OffscreenCanvas 与普通 canvas 的 2D 上下文都能当它用。 */
type FramePainter = {
  drawImage(
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dw: number,
    dh: number
  ): void
}

/** 父窗口经 MessagePort 回的消息；kind 之类附加字段一律忽略。 */
type ParentReply =
  | { type: 'video-pending' }
  | { type: 'video-ready'; wsUrl?: unknown; kind?: unknown }
  | {
      type: 'video-error'
      message?: unknown
      code?: unknown
      cancelled?: unknown
    }

/** 用户取消的判定：显式 cancelled / code 含 cancel / 文案像取消。 */
function isCancellationReply(reply: {
  message: string
  code?: unknown
  cancelled?: unknown
}): boolean {
  if (reply.cancelled === true) return true
  if (typeof reply.code === 'string' && /cancel/i.test(reply.code)) return true
  return /取消|cancel|abort/i.test(reply.message)
}

/**
 * 申请壳原生采集并等到首帧，返回可发送的 MediaStream。
 *
 * 失败（不在壳内、用户取消、超时、ws 断开、首帧解不出来）一律抛错，
 * 迟到的清理都走同一个幂等的 stop()。
 */
export async function captureNativeDisplay(
  profile: CaptureProfileLike,
  request?: NativeCaptureRequest | null,
  timeoutMs = NATIVE_CAPTURE_TIMEOUT_MS
): Promise<NativeDisplayHandle> {
  const origin = desktopShellOrigin()
  if (!origin) throw new Error(t('不在桌面壳内，无法使用原生画面采集'))

  const { port1, port2 } = new MessageChannel()
  let socket: WebSocket | null = null
  let canvas: OffscreenCanvas | HTMLCanvasElement | null = null
  let painter: FramePainter | null = null
  let stream: MediaStream | null = null
  let track: MediaStreamTrack | null = null
  /** 有帧正在解码/绘制：这一轮先丢，等下一帧。 */
  let painting = false
  let stopped = false
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  /** 走解码线程时才有：帧交给 worker，主线程不再碰像素。 */
  let pumpWorker: Worker | null = null
  /** 帧的去处：主线程画布，或 worker（把缓冲转移过去，避免再拷一份）。 */
  let frameSink:
    ((buffer: ArrayBuffer, wire: FrameWire | null) => void) | null = null
  let resolveHandle: (handle: NativeDisplayHandle) => void = () => {}
  let rejectHandle: (error: unknown) => void = () => {}

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  /** 关 ws、停 canvas 流、关 MessageChannel、通知父窗口；幂等。 */
  function stop() {
    if (stopped) return
    stopped = true
    clearTimer()
    if (socket) {
      const closing = socket
      socket = null
      closing.onopen = null
      closing.onmessage = null
      closing.onerror = null
      closing.onclose = null
      try {
        closing.close()
      } catch {
        // 连接已经断了
      }
    }
    if (pumpWorker) {
      const closing = pumpWorker
      pumpWorker = null
      try {
        closing.postMessage({ type: 'stop' })
      } catch {
        // worker 已经没了
      }
      closing.terminate()
    }
    frameSink = null
    track?.stop()
    stream?.getTracks().forEach((item) => item.stop())
    track = null
    stream = null
    canvas = null
    painter = null
    try {
      port1.onmessage = null
      port1.postMessage({ type: 'stop' })
    } catch {
      // 父窗口已经卸载
    }
    port1.close()
  }

  function fail(error: unknown) {
    if (settled) return
    settled = true
    stop()
    rejectHandle(error)
  }

  /** 首帧决定画布尺寸；超过分辨率档上限时等比缩小，宽高取偶数给编码器。 */
  function frameSize(width: number, height: number) {
    // 捕获设置里选的分辨率优先：壳已经按它抓帧，画布再按品质档放大只会糊
    const chosen = request?.options?.maxWidth
    if (chosen && chosen > 0) {
      const scale = Math.min(1, chosen / width)
      return {
        width: Math.max(2, Math.floor((width * scale) / 2) * 2),
        height: Math.max(2, Math.floor((height * scale) / 2) * 2),
      }
    }
    const limit = profile.resolution
    const scale = limit
      ? Math.min(1, limit.width / width, limit.height / height)
      : 1
    return {
      width: Math.max(2, Math.floor((width * scale) / 2) * 2),
      height: Math.max(2, Math.floor((height * scale) / 2) * 2),
    }
  }

  function ensureCanvas(width: number, height: number): boolean {
    if (canvas && painter) return true
    if (typeof OffscreenCanvas !== 'undefined') {
      const offscreen = new OffscreenCanvas(width, height)
      const context = offscreen.getContext('2d')
      // OffscreenCanvas 目前没有 captureStream（Chromium/WebView2 都一样）：
      // 等浏览器实现了就直接用它省一次拷贝，否则退回普通 canvas。
      if (context && isCaptureCanvas(offscreen)) {
        canvas = offscreen
        painter = context
        return true
      }
    }
    const element = document.createElement('canvas')
    element.width = width
    element.height = height
    const context = element.getContext('2d')
    if (!context) return false
    canvas = element
    painter = context
    return true
  }

  /** 首帧画完再 captureStream：否则会先推一帧空白，观众端黑一下。 */
  function startStream() {
    if (stopped || stream) return
    if (!canvas || !isCaptureCanvas(canvas)) {
      fail(new Error(t('画面画布不支持 captureStream')))
      return
    }
    const captured = canvas.captureStream(requestedFrameRate(request?.options))
    const video = captured.getVideoTracks()[0]
    if (!video) {
      fail(new Error(t('原生画面没有产生视频轨')))
      return
    }
    // 'detail'：告诉编码器这是重细节的屏幕内容。默认的 'motion' 会优先保帧率、
    // 在带宽不足时把每一帧压得很糊；屏幕共享要的是看得清。
    video.contentHint = 'detail'
    clearTimer()
    stream = captured
    track = video
    settled = true
    resolveHandle({ stream: captured, stop })
  }

  /**
   * 画布兜底路径（没有 MediaStreamTrackGenerator 时）：只认 JPEG。
   * 壳现在推的是未压缩 NV12 / I420，这条路径已经用不上了，保留只为兼容。
   */
  function paintFrame(buffer: ArrayBuffer, wire: FrameWire | null) {
    if (wire && wire.format !== FRAME_FORMAT_JPEG) {
      fail(new Error(t('当前环境不支持未压缩画面，请更新桌面壳或浏览器')))
      return
    }
    const jpeg = wire
      ? new Uint8Array(buffer, FRAME_WIRE_HEADER)
      : new Uint8Array(buffer)
    paintJPEG(jpeg)
  }

  function paintJPEG(jpeg: Uint8Array<ArrayBuffer>) {
    if (stopped || painting) return
    painting = true
    void (async () => {
      let bitmap: ImageBitmap | null = null
      try {
        bitmap = await createImageBitmap(
          new Blob([jpeg], { type: 'image/jpeg' })
        )
        if (stopped) return
        const size = frameSize(bitmap.width, bitmap.height)
        if (!ensureCanvas(size.width, size.height) || !painter || !canvas) {
          fail(new Error(t('原生画面画布不可用')))
          return
        }
        painter.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
        if (!stream) startStream()
      } catch (error) {
        // 首帧都解不出来说明流是坏的；已经在推的流掉一帧无所谓，等下一帧。
        if (!settled) {
          fail(
            error instanceof Error ? error : new Error(t('原生画面帧解码失败'))
          )
        }
      } finally {
        bitmap?.close()
        painting = false
      }
    })()
  }

  /** MediaStreamTrackGenerator 与 VideoFrame 都在，才能把解码挪出主线程。 */
  function supportsTrackGenerator(): boolean {
    const scope = window as unknown as {
      MediaStreamTrackGenerator?: unknown
    }
    return (
      typeof scope.MediaStreamTrackGenerator === 'function' &&
      typeof VideoFrame === 'function' &&
      typeof Worker === 'function'
    )
  }

  /**
   * 解码线程版本：主线程只把 WebSocket 收到的缓冲转移给 worker，像素处理
   * （JPEG 解码 + VideoFrame 构造）全在 worker 里，页面主线程不再每帧忙一次。
   */
  function startWorkerPipeline(url: string) {
    const scope = window as unknown as {
      MediaStreamTrackGenerator: new (init: {
        kind: 'video'
      }) => MediaStreamTrack
    }
    const generator = new scope.MediaStreamTrackGenerator({ kind: 'video' })
    // 只能转移 WritableStream 本身（转移 writer 会抛 DataCloneError），
    // 也不能先 getWriter 锁住它，否则转移时会报 stream locked。
    const writable = (
      generator as unknown as { writable: WritableStream<VideoFrame> }
    ).writable
    const worker = new Worker(
      new URL('./video-pump.worker.ts', import.meta.url),
      {
        type: 'module',
      }
    )
    pumpWorker = worker
    worker.onmessage = (event: MessageEvent) => {
      const reply = event.data as {
        type?: string
        message?: string
        format?: number
      } | null
      if (!reply || typeof reply !== 'object') return
      if (reply.type === 'first-frame') {
        if (settled || stopped) return
        clearTimer()
        generator.contentHint = 'detail'
        const captured = new MediaStream([generator])
        stream = captured
        track = generator
        settled = true
        console.info(
          '[share] native capture via worker pipeline',
          reply.format === FRAME_FORMAT_NV12 ? 'nv12' : 'i420'
        )
        resolveHandle({ stream: captured, stop })
        return
      }
      if (reply.type === 'error') {
        const message =
          typeof reply.message === 'string' && reply.message
            ? reply.message
            : t('原生画面帧解码失败')
        if (!settled) fail(new NativeCaptureFailedError(message))
        else console.warn('[share] video pump error:', message)
      }
    }
    frameSink = (buffer, wire) => {
      // 缓冲直接转移（零拷贝）；worker 只保留最新一帧。
      // NV12 / I420 帧进 worker 后不解码，直接包成 VideoFrame。
      worker.postMessage(
        {
          type: 'frame',
          buffer,
          timestamp: performance.now(),
          format: wire?.format ?? FRAME_FORMAT_JPEG,
          // 老壳推的是裸 JPEG，没有帧头；worker 按这个偏移决定跳不跳。
          header: wire ? FRAME_WIRE_HEADER : 0,
          width: wire?.width ?? 0,
          height: wire?.height ?? 0,
        },
        [buffer]
      )
    }
    worker.postMessage(
      { type: 'start', maxWidth: request?.options?.maxWidth, writable },
      [writable as unknown as Transferable]
    )
    openSocket(url)
  }

  function openSocket(url: string) {
    let opened: WebSocket
    try {
      opened = new WebSocket(url)
    } catch (error) {
      fail(
        error instanceof Error ? error : new Error(t('原生画面连接创建失败'))
      )
      return
    }
    opened.binaryType = 'arraybuffer'
    socket = opened
    opened.onmessage = (event: MessageEvent) => {
      const data: unknown = event.data
      if (typeof data === 'string') {
        // 壳的控制消息：采集一帧都没有时它会说明原因，别让页面一直等。
        try {
          const message = JSON.parse(data) as {
            type?: unknown
            message?: unknown
          }
          if (message?.type === 'capture-error') {
            const text =
              typeof message.message === 'string' && message.message
                ? message.message
                : t('原生画面采集失败')
            fail(new NativeCaptureFailedError(text))
          }
        } catch {
          // 不是 JSON 就当噪声忽略
        }
        return
      }
      if (data instanceof ArrayBuffer) {
        const wire = parseFrameWire(data)
        if (frameSink) frameSink(data, wire)
        else paintFrame(data, wire)
        return
      }
      // binaryType 已经是 arraybuffer；这里只是兜底少数实现给 Blob 的情况。
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        void data.arrayBuffer().then(
          (buffer) => {
            paintFrame(buffer, parseFrameWire(buffer))
          },
          () => undefined
        )
      }
    }
    opened.onerror = () => {
      if (!settled) fail(new NativeCaptureFailedError(t('原生画面连接失败')))
    }
    opened.onclose = () => {
      if (socket === opened) socket = null
      if (!settled) {
        fail(new NativeCaptureFailedError(t('原生画面连接已断开')))
        return
      }
      // 服务端/父窗口主动断开：本地轨道收掉，并补一个 ended，
      // 让页面按「共享结束」收尾（getDisplayMedia 的轨结束时会自己抛 ended）。
      const ended = track
      stop()
      if (ended) queueMicrotask(() => ended.dispatchEvent(new Event('ended')))
    }
  }

  port1.onmessage = (event: MessageEvent) => {
    const reply = event.data as ParentReply | null
    if (!reply || typeof reply !== 'object') return
    console.info('[share] native capture reply:', reply.type)
    if (reply.type === 'video-pending') {
      // 壳已经弹出选择框等用户动手：选多久都该等，换成一条很宽的死线。
      clearTimer()
      timer = setTimeout(
        () => fail(new Error(t('等待选择共享画面超时'))),
        NATIVE_SELECT_TIMEOUT_MS
      )
      return
    }
    if (reply.type === 'video-error') {
      const message =
        typeof reply.message === 'string' && reply.message
          ? reply.message
          : t('原生画面采集失败')
      const cancelled = isCancellationReply({
        message,
        code: reply.code,
        cancelled: reply.cancelled,
      })
      fail(
        cancelled
          ? new NativeCaptureCancelledError(message)
          : new NativeCaptureFailedError(message)
      )
      return
    }
    if (reply.type !== 'video-ready' || socket) return
    const { wsUrl } = reply
    if (typeof wsUrl !== 'string' || !wsUrl) {
      fail(new Error(t('原生画面地址无效')))
      return
    }
    // 用户选完了：把「选窗口」的死线换成「等首帧」的死线。
    clearTimer()
    timer = setTimeout(
      () => fail(new NativeCaptureFailedError(t('原生画面首帧超时'))),
      NATIVE_FIRST_FRAME_TIMEOUT_MS
    )
    if (supportsTrackGenerator()) {
      try {
        startWorkerPipeline(wsUrl)
      } catch (error) {
        // 转移失败这类问题不该让整场共享挂掉，退回主线程画布路径。
        console.warn(
          '[share] worker pipeline unavailable, falling back to canvas:',
          error
        )
        pumpWorker?.terminate()
        pumpWorker = null
        frameSink = null
        openSocket(wsUrl)
      }
    } else {
      openSocket(wsUrl)
    }
  }

  const handle = new Promise<NativeDisplayHandle>((resolve, reject) => {
    resolveHandle = resolve
    rejectHandle = reject
  })
  timer = setTimeout(
    () =>
      fail(
        new Error(
          t('画面采集超时：桌面壳 {{value}} 秒内没有返回画面', {
            value: Math.round(timeoutMs / 1000),
          })
        )
      ),
    timeoutMs
  )
  console.info(
    '[share] native capture request sent, parent=',
    origin,
    request ? JSON.stringify(request) : '(shell dialog)'
  )
  try {
    window.parent.postMessage(
      {
        type: 'zv-room-capture',
        action: 'open',
        request: request
          ? { kind: 'auto', params: request.params, options: request.options }
          : { kind: 'auto' },
      },
      origin,
      [port2]
    )
  } catch (error) {
    fail(error instanceof Error ? error : new Error(t('无法向桌面壳申请画面')))
  }

  try {
    return await handle
  } catch (error) {
    // fail() 里已经清过；这里兜住「还没 settled 就被打断」的边角。
    stop()
    throw error
  }
}
