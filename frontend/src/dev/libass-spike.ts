/**
 * libass（JASSUB）P0 验证页逻辑。
 *
 * 只服务于 `frontend/libass-spike.html`（dev server 手动打开，默认不进构建产物）。
 * 验证四件事：
 *  1. 黑边定位：canvas 是否贴合「画面矩形」而不是 video 元素盒
 *  2. 时间同步：play / pause / seek / 倍速 / timeOffset
 *  3. 字体：woff2 能否被 freetype 吃下、CJK 是否出字（而不是豆腐块）
 *  4. 层级与性能：canvas 是否在 video 之上、帧率、ready 耗时
 */
import JASSUB from 'jassub'
import workerUrl from 'jassub/dist/worker/worker.js?worker&url'
import modernWasmUrl from 'jassub/dist/wasm/jassub-worker-modern.wasm?url'
import modernWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker-modern.js?url'
import legacyWasmUrl from 'jassub/dist/wasm/jassub-worker.wasm?url'
import legacyWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker.js?url'

const FONT_URL = '/fonts/NotoSansSC-Regular.subset.woff2'
const FONT_FAMILY = 'Source Han Sans CN'

// ── ASS 样本 ─────────────────────────────────────────────

const ASS_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
ScaledBorderAndShadow: yes
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${FONT_FAMILY},44,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,40,1
Style: Sign,${FONT_FAMILY},60,&H0000D7FF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,4,2,8,40,40,30,1
Style: Kara,${FONT_FAMILY},52,&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,0,0,0,0,100,100,2,0,1,3,1,2,40,40,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`

const SAMPLES: Record<string, string> = {
  position: `Dialogue: 0,0:00:00.20,0:00:02.60,Default,,0,0,0,,{\\pos(640,660)}底部居中 \\pos(640,660)
Dialogue: 0,0:00:00.20,0:00:02.60,Sign,,0,0,0,,{\\pos(640,90)}顶部注释样式 \\an8
Dialogue: 0,0:00:02.60,0:00:05.00,Default,,0,0,0,,{\\move(160,360,1120,360,2600,5000)}横向移动 \\move
Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,{\\fad(400,400)\\t(0,1800,\\fscx140\\fscy140)}淡入 + 放大 \\t
Dialogue: 0,0:00:07.00,0:00:08.00,Default,,0,0,0,,{\\an7\\pos(40,40)}左上角 \\an7
`,
  karaoke: `Dialogue: 0,0:00:00.30,0:00:05.50,Kara,,0,0,0,,{\\k40}卡{\\k40}拉{\\k40}OK{\\k60} 逐字高亮
Dialogue: 0,0:00:05.50,0:00:08.00,Kara,,0,0,0,,{\\kf80}扫{\\kf80}过{\\kf80}式{\\kf120} 卡拉OK
`,
  styles: `Dialogue: 0,0:00:00.20,0:00:03.00,Default,,0,0,0,,第一行默认样式\\N第二行带{\\b1}加粗{\\b0}与{\\c&H0000FF&}红色{\\c&HFFFFFF&}内联颜色
Dialogue: 1,0:00:00.20,0:00:03.00,Sign,,0,0,0,,{\\fad(300,300)\\frz-3}顶部 Sign 样式（Layer 1）
Dialogue: 0,0:00:03.00,0:00:06.00,Default,,0,0,0,,这是一行很长的字幕用来验证自动换行与边距是否按 PlayRes 生效，长到必须折行才放得下，继续加长继续加长
Dialogue: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,{\\an8\\pos(640,520)}中上偏下位置 \\an8
`,
  layers: `Dialogue: 0,0:00:00.20,0:00:04.00,Default,,0,0,0,,底层文字（Layer 0）
Dialogue: 1,0:00:00.20,0:00:04.00,Sign,,0,0,0,,{\\pos(640,300)\\frz-8\\t(0,2000,\\fsp6)}上层旋转文字（Layer 1）
Dialogue: 0,0:00:04.00,0:00:08.00,Default,,0,0,0,,{\\an5\\pos(640,360)\\bord6\\shad0}描边 6 无阴影 \\bord6
Dialogue: 0,0:00:04.00,0:00:08.00,Kara,,0,0,0,,{\\an5\\pos(640,420)\\alpha&H80&}半透明文字 \\alpha
`,
}

// ── DOM ─────────────────────────────────────────────────

const stage = document.getElementById('stage') as HTMLDivElement
const video = document.getElementById('video') as HTMLVideoElement
const pictureBox = document.getElementById('picture-box') as HTMLDivElement
const metricsEl = document.getElementById('metrics') as HTMLDivElement
const logEl = document.getElementById('log') as HTMLDivElement
const aspectSel = document.getElementById('aspect') as HTMLSelectElement
const sampleSel = document.getElementById('sample') as HTMLSelectElement
const fontSel = document.getElementById('fonts') as HTMLSelectElement
const offsetInput = document.getElementById('offset') as HTMLInputElement
const offsetVal = document.getElementById('offset-val') as HTMLSpanElement
const showBox = document.getElementById('showbox') as HTMLInputElement
const rateSel = document.getElementById('rate') as HTMLSelectElement

const errors: string[] = []
const logLines: string[] = []

function log(message: string, isError = false) {
  const line = `[${new Date().toLocaleTimeString()}] ${message}`
  logLines.push(line)
  if (isError) errors.push(message)
  if (logLines.length > 120) logLines.shift()
  logEl.textContent = logLines.join('\n')
  const errSpan = document.createElement('span')
  if (isError) {
    errSpan.className = 'err'
    logEl.appendChild(errSpan)
  }
}
window.addEventListener('error', (e) =>
  log(`window.onerror: ${e.message}`, true)
)
window.addEventListener('unhandledrejection', (e) =>
  log(`unhandledrejection: ${String(e.reason)}`, true)
)

// ── 合成测试视频（无需外部素材）────────────────────────

let generatedUrl: string | null = null
let generating = false

async function generateTestVideo(): Promise<void> {
  if (generating) return
  generating = true
  try {
    if (generatedUrl) URL.revokeObjectURL(generatedUrl)
    const canvas = document.createElement('canvas')
    canvas.width = 1280
    canvas.height = 720
    const ctx = canvas.getContext('2d')!
    const stream = canvas.captureStream(30)
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : 'video/webm'
    const recorder = new MediaRecorder(stream, { mimeType: mime })
    const chunks: BlobPart[] = []
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data)
    }
    const done = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve()
    })
    recorder.start()

    const start = performance.now()
    await new Promise<void>((resolve) => {
      const draw = () => {
        const t = (performance.now() - start) / 1000
        // 背景：网格 + 渐变，便于观察缩放与黑边
        const g = ctx.createLinearGradient(0, 0, 1280, 720)
        g.addColorStop(0, '#101820')
        g.addColorStop(1, '#1b2735')
        ctx.fillStyle = g
        ctx.fillRect(0, 0, 1280, 720)
        ctx.strokeStyle = 'rgba(255,255,255,0.08)'
        ctx.lineWidth = 1
        for (let x = 0; x <= 1280; x += 80) {
          ctx.beginPath()
          ctx.moveTo(x, 0)
          ctx.lineTo(x, 720)
          ctx.stroke()
        }
        for (let y = 0; y <= 720; y += 80) {
          ctx.beginPath()
          ctx.moveTo(0, y)
          ctx.lineTo(1280, y)
          ctx.stroke()
        }
        // 画面边界红框：用于核对字幕/画布是否对齐到画面而不是元素盒
        ctx.strokeStyle = '#f85149'
        ctx.lineWidth = 6
        ctx.strokeRect(3, 3, 1274, 714)
        // 移动竖条 + 时间码
        const barX = (t / 8) * 1180 + 20
        ctx.fillStyle = 'rgba(88,166,255,0.85)'
        ctx.fillRect(barX, 60, 40, 600)
        ctx.fillStyle = '#ffffff'
        ctx.font = '600 72px "Segoe UI", system-ui, sans-serif'
        ctx.textAlign = 'center'
        ctx.fillText(t.toFixed(2) + 's', 640, 340)
        ctx.font = '400 28px "Segoe UI", system-ui, sans-serif'
        ctx.fillStyle = 'rgba(255,255,255,0.65)'
        ctx.fillText('1280×720 synthetic test pattern', 640, 396)
        if (t < 8) requestAnimationFrame(draw)
        else resolve()
      }
      draw()
    })
    recorder.stop()
    await done
    stream.getTracks().forEach((t) => t.stop())

    const blob = new Blob(chunks, { type: mime })
    generatedUrl = URL.createObjectURL(blob)
    video.src = generatedUrl
    video.loop = true
    await new Promise<void>((resolve) => {
      if (video.readyState >= 2) resolve()
      else video.addEventListener('loadeddata', () => resolve(), { once: true })
    })
    await video
      .play()
      .catch((err) => log(`自动播放被拒绝：${String(err)}`, true))
    log(`测试视频已生成：${(blob.size / 1024).toFixed(0)} KB（${mime}）`)
    setAspect(aspectSel.value)
  } catch (err) {
    log(`生成测试视频失败：${String(err)}`, true)
  } finally {
    generating = false
  }
}

// ── JASSUB 实例 ──────────────────────────────────────────

let instance: JASSUB | null = null
let canvasEl: HTMLCanvasElement | null = null
/** 实例换代令牌：resize/重绘异步，切实例后旧调用会打进已销毁的 remote */
let instanceToken = 0

/**
 * 等 renderer 就绪。
 *
 * 坑：JASSUB 的 `ready` 和 `this.renderer` 的赋值是两条异步链，
 * `await instance.ready` 之后 renderer 仍可能是 undefined，
 * 此时调用 resize/setTrack 会抛 "Cannot read properties of undefined (reading '_resizeCanvas')"。
 * 必须先轮询到 renderer 可用。
 */
async function waitForRenderer(
  target: JASSUB,
  timeoutMs = 3000
): Promise<boolean> {
  const t0 = performance.now()
  const hasRenderer = () =>
    Boolean((target as unknown as { renderer?: unknown }).renderer)
  while (performance.now() - t0 < timeoutMs) {
    if (hasRenderer()) return true
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  return false
}

/**
 * 强制重绘。
 *
 * JASSUB 的渲染循环挂在 video 的 requestVideoFrameCallback 上：暂停时不出新帧，
 * 切轨道 / 改尺寸后必须主动 resize(true) 触发重绘，否则画面停在旧字幕或空白。
 */
async function forceRepaint(): Promise<void> {
  const current = instance
  if (!current) return
  if (!(await waitForRenderer(current))) {
    log('renderer 3s 内未就绪，跳过重绘', true)
    return
  }
  const token = instanceToken
  try {
    await current.resize(true)
    if (token !== instanceToken) return
  } catch (err) {
    log(`resize 失败：${String(err)}`, true)
  }
}
let readyMs = 0
let fontStatus = '未加载'

function currentAss(): string {
  return ASS_HEADER + (SAMPLES[sampleSel.value] ?? '')
}

async function createInstance(): Promise<void> {
  instanceToken += 1
  await destroyInstance(false)
  const fonts =
    fontSel.value === 'han'
      ? [FONT_URL]
      : fontSel.value === 'none'
        ? []
        : undefined

  const t0 = performance.now()
  log(`创建 JASSUB（字体=${fontSel.value}，样本=${sampleSel.value}）`)
  const created = new JASSUB({
    video,
    subContent: currentAss(),
    workerUrl,
    wasmUrl: legacyWasmUrl,
    modernWasmUrl,
    wasmWorkerUrl: legacyWasmWorkerUrl,
    modernWasmWorkerUrl,
    ...(fonts ? { fonts } : {}),
    defaultFont: fontSel.value === 'none' ? 'Arial' : FONT_FAMILY,
    // 不弹本地字体授权（桌面端会弹系统面板，验证页不需要）
    queryFonts: false,
    maxRenderHeight: 1080,
    prescaleFactor: 1,
    timeOffset: Number(offsetInput.value),
    debug: false,
  })
  instance = created
  try {
    await created.ready
    readyMs = performance.now() - t0
    const rendererReady = await waitForRenderer(created)
    log(
      `JASSUB ready：${readyMs.toFixed(0)} ms，renderer ${rendererReady ? '已就绪' : '未就绪'}`
    )
  } catch (err) {
    log(`JASSUB ready 失败：${String(err)}`, true)
    return
  }

  // 字体是否真的进到 libass（woff2 支持的关键验证）
  if (fontSel.value === 'han') {
    try {
      const ok = await created.renderer.addFonts([FONT_URL])
      fontStatus = ok ? '已注入' : '注入失败'
      log(`addFonts(woff2) → ${ok}`)
    } catch (err) {
      fontStatus = '注入异常'
      log(`addFonts 异常：${String(err)}`, true)
    }
  } else {
    fontStatus =
      fontSel.value === 'none' ? '未加载（预期豆腐块）' : '仅默认字体'
  }

  await forceRepaint()

  canvasEl = stage.querySelector('canvas')
  if (canvasEl) {
    canvasEl.style.pointerEvents = 'none'
    canvasEl.style.zIndex = '1'
  } else {
    log('未找到 JASSUB 创建的 canvas（层级需人工确认）', true)
  }
  syncBox()
}

async function destroyInstance(clearLog = true): Promise<void> {
  if (!instance) return
  try {
    await instance.destroy()
    if (clearLog) log('实例已销毁')
  } catch (err) {
    log(`销毁失败：${String(err)}`, true)
  }
  instance = null
  canvasEl = null
}

async function rebuild(): Promise<void> {
  await createInstance()
}

// ── 布局 / 度量 ──────────────────────────────────────────

/** 与产品里 SubtitleOverlay 相同的 contain 画面矩形推算 */
function computePictureRect(): { x: number; y: number; w: number; h: number } {
  const rect = video.getBoundingClientRect()
  const vw = video.videoWidth || rect.width
  const vh = video.videoHeight || rect.height
  const scale = Math.min(rect.width / vw, rect.height / vh)
  const w = vw * scale
  const h = vh * scale
  return {
    x: (rect.width - w) / 2,
    y: (rect.height - h) / 2,
    w,
    h,
  }
}

function setAspect(value: string): void {
  stage.style.aspectRatio = value
  requestAnimationFrame(() => {
    syncBox()
    void forceRepaint()
  })
}

function syncBox(): void {
  const stageRect = stage.getBoundingClientRect()
  const pic = computePictureRect()
  const videoRect = video.getBoundingClientRect()
  pictureBox.style.left = `${videoRect.left - stageRect.left + pic.x}px`
  pictureBox.style.top = `${videoRect.top - stageRect.top + pic.y}px`
  pictureBox.style.width = `${pic.w}px`
  pictureBox.style.height = `${pic.h}px`
}

let fps = 0
let frames = 0
let fpsWindowStart = performance.now()

function tickFps(): void {
  frames += 1
  const now = performance.now()
  if (now - fpsWindowStart >= 1000) {
    fps = (frames * 1000) / (now - fpsWindowStart)
    frames = 0
    fpsWindowStart = now
    renderMetrics()
  }
  requestAnimationFrame(tickFps)
}

function rectInfo(el: Element | null): string {
  if (!el) return 'n/a'
  const stageRect = stage.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  return `${(r.left - stageRect.left).toFixed(1)},${(r.top - stageRect.top).toFixed(1)} ${r.width.toFixed(1)}×${r.height.toFixed(1)}`
}

function renderMetrics(): void {
  const pic = computePictureRect()
  const duration = Number.isFinite(video.duration)
    ? video.duration.toFixed(2)
    : '∞'
  metricsEl.innerHTML = [
    `ready        <b>${readyMs ? readyMs.toFixed(0) + ' ms' : '-'}</b>`,
    `video        <b>${video.videoWidth}×${video.videoHeight}</b>  t=<b>${video.currentTime.toFixed(2)}</b>/${duration}s  rate=<b>${video.playbackRate}</b>`,
    `video box    ${rectInfo(video)}`,
    `picture      ${pic.x.toFixed(1)},${pic.y.toFixed(1)} ${pic.w.toFixed(1)}×${pic.h.toFixed(1)}`,
    `libass canvas ${rectInfo(canvasEl)}`,
    `字体          <b>${fontStatus}</b>`,
    `fps          <b>${fps.toFixed(0)}</b>`,
    `errors       <b>${errors.length}</b>`,
  ].join('\n')
}

// ── 事件绑定 ─────────────────────────────────────────────

aspectSel.addEventListener('change', () => setAspect(aspectSel.value))
showBox.addEventListener('change', () => {
  stage.classList.toggle('show-box', showBox.checked)
})

sampleSel.addEventListener('change', async () => {
  if (!instance) return
  const t0 = performance.now()
  try {
    await waitForRenderer(instance)
    await instance.renderer.setTrack(currentAss())
    await forceRepaint()
    log(
      `setTrack(${sampleSel.value})：${(performance.now() - t0).toFixed(0)} ms`
    )
  } catch (err) {
    log(`setTrack 失败：${String(err)}`, true)
  }
})

fontSel.addEventListener('change', () => {
  void createInstance()
})

offsetInput.addEventListener('input', () => {
  const value = Number(offsetInput.value)
  offsetVal.textContent = `${value.toFixed(1)}s`
  if (instance) instance.timeOffset = value
})

document
  .getElementById('regenerate')!
  .addEventListener('click', () => void generateTestVideo())
document.getElementById('playpause')!.addEventListener('click', () => {
  if (video.paused) void video.play()
  else video.pause()
})
document
  .getElementById('rebuild')!
  .addEventListener('click', () => void rebuild())
document
  .getElementById('destroy')!
  .addEventListener('click', () => void destroyInstance())
rateSel.addEventListener('change', () => {
  video.playbackRate = Number(rateSel.value)
})

new ResizeObserver(() => {
  syncBox()
  renderMetrics()
}).observe(video)

video.addEventListener('seeked', () => renderMetrics())
video.addEventListener('ratechange', () => renderMetrics())
video.addEventListener('timeupdate', () => renderMetrics())
window.addEventListener('beforeunload', () => {
  void instance?.destroy()
})

// ── 自动化钩子（Playwright 用）──────────────────────────

interface SpikeApi {
  ready: Promise<void>
  state: () => {
    readyMs: number
    fps: number
    fontStatus: string
    errors: string[]
    canvasRect: { x: number; y: number; w: number; h: number } | null
    pictureRect: { x: number; y: number; w: number; h: number }
    videoSize: { w: number; h: number }
    currentTime: number
    instanceAlive: boolean
  }
  setAspect: (v: string) => void
  setSample: (v: string) => Promise<void>
  setFonts: (v: string) => Promise<void>
  seek: (t: number) => Promise<void>
  play: () => Promise<void>
  pause: () => void
  rebuild: () => Promise<void>
  errors: string[]
}

function currentCanvasRect() {
  if (!canvasEl) return null
  const stageRect = stage.getBoundingClientRect()
  const r = canvasEl.getBoundingClientRect()
  return {
    x: r.left - stageRect.left,
    y: r.top - stageRect.top,
    w: r.width,
    h: r.height,
  }
}

const readyPromise = (async () => {
  await generateTestVideo()
  await createInstance()
})()

const api: SpikeApi = {
  ready: readyPromise,
  state: () => ({
    readyMs,
    fps,
    fontStatus,
    errors: [...errors],
    canvasRect: currentCanvasRect(),
    pictureRect: computePictureRect(),
    videoSize: { w: video.videoWidth, h: video.videoHeight },
    currentTime: video.currentTime,
    instanceAlive: instance !== null,
  }),
  setAspect: (v) => {
    aspectSel.value = v
    setAspect(v)
  },
  setSample: async (v) => {
    sampleSel.value = v
    if (instance && (await waitForRenderer(instance))) {
      await instance.renderer.setTrack(currentAss())
    }
    await forceRepaint()
  },
  setFonts: async (v) => {
    fontSel.value = v
    await createInstance()
  },
  seek: async (t) => {
    video.currentTime = t
    await new Promise<void>((resolve) => {
      const onSeeked = () => resolve()
      video.addEventListener('seeked', onSeeked, { once: true })
      setTimeout(resolve, 1500)
    })
    await forceRepaint()
  },
  play: () => video.play(),
  pause: () => video.pause(),
  rebuild,
  errors,
}

;(window as unknown as { __libassSpike: SpikeApi }).__libassSpike = api

stage.classList.toggle('show-box', showBox.checked)
setAspect(aspectSel.value)
tickFps()
renderMetrics()
log('spike 初始化')
