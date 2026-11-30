/**
 * libass 字幕层回归探针（P4 自动化部分）。
 *
 * 打开 `subtitle-layer-probe.html`（真实组件，无后端依赖），跑尺寸 / 层级 /
 * 格式分派 / 性能四组断言，截图落在 docs/probe/（docs/ 已被 gitignore）。
 *
 * 用法：
 *   node scripts/probe-libass.mjs                # 自动起 vite（5191）再跑
 *   PROBE_URL=http://127.0.0.1:5174/subtitle-layer-probe.html node scripts/probe-libass.mjs
 *
 * 只覆盖桌面 Chrome。iOS Safari / Android WebView / WebView2 的差异项见
 * docs/p4-libass-matrix.md 的手工清单——那些设备上真正要看的是 CPU 与耗电，
 * 自动化拿不到，别把这里的 headless 数字当性能结论。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]
const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p))
const PORT = 5191
const OUT_DIR = join(process.cwd(), 'docs', 'probe')

/** 与探针里的 STAGE_SIZE 保持一致：尺寸必须真的变，否则比例断言是假绿 */
const STAGE_SIZE = {
  '16:9': { width: 854, height: 480 },
  '4:3': { width: 720, height: 540 },
  '9:16': { width: 320, height: 569 },
  '360x640': { width: 360, height: 640 },
}

/** 结果表：[名称, 通过?, 说明] */
const results = []
function check(name, ok, detail) {
  results.push([name, ok, detail])
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`)
}

let vite = null
async function ensureServer() {
  if (process.env.PROBE_URL) return process.env.PROBE_URL
  const url = `http://127.0.0.1:${PORT}/subtitle-layer-probe.html`
  // 依赖可能被 hoist 到仓库根，必须用绝对路径；cwd 指到 frontend 才能读到 vite.config
  const viteBin = join(process.cwd(), 'node_modules', 'vite', 'bin', 'vite.js')
  vite = spawn(process.execPath, [viteBin, '--port', String(PORT), '--strictPort'], {
    cwd: join(process.cwd(), 'frontend'),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let viteLog = ''
  vite.stdout.on('data', (d) => {
    viteLog += String(d)
  })
  vite.stderr.on('data', (d) => {
    viteLog += String(d)
  })
  vite.on('exit', (code) => {
    if (code) console.error(`vite 退出（${code}）：\n${viteLog.slice(-800)}`)
  })
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      const res = await fetch(url)
      if (res.ok) return url
    } catch {
      /* 还没起来 */
    }
  }
  throw new Error('vite 未能启动')
}

const url = await ensureServer()
if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true })

const browser = await chromium.launch({
  ...(chromePath ? { executablePath: chromePath } : { channel: 'chrome' }),
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required'],
})
const page = await browser.newPage({ viewport: { width: 1200, height: 820 } })
const problems = []
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
page.on('console', (m) => {
  // 探针页没声明 favicon，浏览器会自动请求 /favicon.ico → 404，与字幕无关
  // 资源 404 的 console 文本不带 URL，真实 URL 由下面的 response 钩子记录
  if (m.type() === 'error' && !/Failed to load resource/i.test(m.text()))
    problems.push(`console: ${m.text()}`)
})
page.on('response', (r) => {
  if (r.status() >= 400 && !r.url().includes('favicon')) problems.push(`${r.status()} ${r.url()}`)
})

await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(
  () => window.__layerProbe && document.querySelector('video')?.readyState >= 2,
  null,
  { timeout: 30000 }
)
await page.evaluate(() => window.__layerProbe.ready())

const state = () => page.evaluate(() => window.__layerProbe.state())
async function waitFor(pred, ms = 20000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const s = await state()
    if (pred(s)) return s
    await page.waitForTimeout(150)
  }
  return await state()
}
const setAspect = (name) => page.evaluate((n) => window.__layerProbe.setAspect(n), name)
const setKind = (k) => page.evaluate((n) => window.__layerProbe.setKind(n), k)
const shot = (name) => page.locator('.stage').screenshot({ path: join(OUT_DIR, name) })

// CDP 主线程占用：wasm 渲染在 worker 里，主线程指标只用来证明「没拖累 UI」
const cdp = await page.context().newCDPSession(page)
await cdp.send('Performance.enable')
async function mainThreadBusyMs() {
  const { metrics } = await cdp.send('Performance.getMetrics')
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]))
  return (map.TaskDuration ?? 0) * 1000
}

// ── 1. libass 基础就绪 ──────────────────────────────────────
// Mount after the video has settled at the paused reference frame.
await page.evaluate(() => window.__layerProbe.setMode('compat'))
await page.locator('canvas.JASSUB').waitFor({ state: 'detached' })
await page.evaluate(() => window.__layerProbe.setMode('libass'))
const s0 = await waitFor((s) => s.canvasPrimed && !s.hasCompatDom)
check('libass 挂载', s0.hasCanvas, `canvas=${JSON.stringify(s0.canvasRect)}`)
check('16:9 贴合画面矩形', s0.maxDelta !== null && s0.maxDelta <= 1, `偏差 ${s0.maxDelta}px`)
check(
  '字幕在视频之上',
  s0.canvasZIndex !== null && s0.videoZIndex !== null && s0.canvasZIndex > s0.videoZIndex,
  `canvas z=${s0.canvasZIndex} > video z=${s0.videoZIndex}`
)
check(
  '挂载时已主动画过一帧',
  s0.canvasPrimed === true,
  '暂停进房时若不走 manualRender，画布会一直空着'
)
check(
  '字幕在弹幕层之下',
  s0.canvasZIndex !== null && s0.layerZIndex !== null && s0.canvasZIndex < s0.layerZIndex,
  `canvas z=${s0.canvasZIndex} < layers z=${s0.layerZIndex}`
)
await shot('01-16x9.png')

// Compare actual subtitle pixels on the same paused video frame.
const fontPicker = page.locator('details').first()
const canvas = page.locator('canvas.JASSUB')
const original = await shot('01-font-default.png')
await canvas.evaluate((el) => { el.style.visibility = 'hidden' })
const withoutSubtitles = await page.locator('.stage').screenshot()
await canvas.evaluate((el) => { el.style.visibility = '' })
async function waitForFontPixels(name, matches) {
  const deadline = Date.now() + 4000
  do {
    const pixels = await shot(name)
    if (matches(pixels)) return pixels
    await page.waitForTimeout(100)
  } while (Date.now() < deadline)
  return null
}
const installFont = async (option) => {
  const previous = await canvas.elementHandle()
  await option.click()
  await page.waitForFunction((el) => !el.isConnected, previous)
  await page.locator('canvas.JASSUB[data-zviewer-primed="1"]').waitFor()
  await page.locator('[data-subtitle-compat]').waitFor({ state: 'detached' })
}
await fontPicker.locator('summary').click()
const fontOption = (name) => fontPicker.getByRole('button', { name, exact: true })
await installFont(fontOption(/^(思源黑体|Source Han Sans)$/))
const bundled = await waitForFontPixels(
  '01-font-bundled.png',
  (pixels) => !pixels.equals(withoutSubtitles) && !pixels.equals(original)
)
check(
  '切换内置字体后暂停帧已重绘',
  !original.equals(withoutSubtitles) && Boolean(bundled) && (await state()).videoPaused
)

if (await page.evaluate(() => typeof window.queryLocalFonts === 'function')) {
  await page.context().grantPermissions(['local-fonts'])
  await fontPicker.getByRole('button', { name: /枚举本机系统字体|Scan local system fonts/i }).click()
  // The Windows probe can choose Times New Roman from the real enumerated list.
  if (process.platform === 'win32') {
    const times = fontOption('Times New Roman').nth(1)
    await installFont(times)
    const local = await waitForFontPixels(
      '01-font-system.png',
      (pixels) => !pixels.equals(withoutSubtitles) && !pixels.equals(original) &&
        (!bundled || !pixels.equals(bundled))
    )
    check('已授权系统字体实际进入 libass', Boolean(local))
  }
}
await installFont(fontOption(/^(默认|Default)$/))
const restored = await waitForFontPixels('01-font-restored.png', (pixels) => pixels.equals(original))
check('恢复默认后还原 ASS 画面', Boolean(restored), `time=${(await state()).currentTime}s`)
await fontPicker.locator('summary').click()

// ── 2. 容器比例矩阵（含竖屏手机尺寸）────────────────────────
for (const name of ['4:3', '9:16', '360x640']) {
  await setAspect(name)
  const want = STAGE_SIZE[name]
  // 必须同时等到 canvas 跟上（stage 先变、canvas 由 ResizeObserver 异步跟），
  // 只看 stage 会立刻返回并拿到上一轮的 canvas 尺寸
  const s = await waitFor(
    (x) =>
      x.stage.w === want.width &&
      x.stage.h === want.height &&
      x.maxDelta !== null &&
      x.maxDelta <= 1,
    8000
  )
  check(
    `${name} 尺寸已切换`,
    s.stage.w === want.width && s.stage.h === want.height,
    `stage=${s.stage.w}x${s.stage.h} 期望 ${want.width}x${want.height}`
  )
  check(
    `${name} 贴合画面矩形`,
    s.maxDelta !== null && s.maxDelta <= 1,
    `canvas=${JSON.stringify(s.canvasRect)} 期望=${JSON.stringify(s.expectedRect)} 偏差 ${s.maxDelta}px`
  )
  await shot(`02-aspect-${name.replace(':', 'x')}.png`)
}
// 4:3 留一张「字幕 + 弹幕 + 控制栏」的层级证据图
await setAspect('4:3')
await page.waitForTimeout(900)
await shot('03-layers.png')

// ── 3. 全屏 ────────────────────────────────────────────────
await setAspect('16:9')
await page.waitForTimeout(400)
let fs = await page.evaluate(() => window.__layerProbe.fullscreen(true))
if (!fs) {
  // headless 下容器全屏可能被拒：用视口放大模拟「全屏后容器变大」这一必要条件
  await page.setViewportSize({ width: 1600, height: 1000 })
  fs = 'viewport'
}
const sf = await waitFor((x) => x.maxDelta !== null && x.maxDelta <= 1, 8000)
check(
  `全屏后贴合（${fs === 'viewport' ? '视口模拟' : '真实全屏'}）`,
  sf.maxDelta !== null && sf.maxDelta <= 1,
  `stage=${sf.stage.w}x${sf.stage.h} 偏差 ${sf.maxDelta}px`
)
await shot('04-fullscreen.png')
if (fs === true) await page.evaluate(() => window.__layerProbe.fullscreen(false))
await page.setViewportSize({ width: 1200, height: 820 })

// ── 4. 格式分派：SRT / PGS / 未定型 必须走兼容层 ────────────
await setKind('srt')
const sSrt = await waitFor((x) => !x.hasCanvas && x.kind === 'srt' && x.hasCompatDom, 8000)
check(
  'SRT 走兼容层',
  !sSrt.hasCanvas && sSrt.hasCompatDom,
  `hasCanvas=${sSrt.hasCanvas} compatDom=${sSrt.hasCompatDom}「${sSrt.compatText.trim()}」`
)

await setKind('pgs')
const sPgs = await waitFor((x) => !x.hasCanvas && x.kind === 'pgs' && x.hasCompatDom, 8000)
check(
  'PGS 位图走兼容层',
  !sPgs.hasCanvas && sPgs.hasCompatDom,
  `hasCanvas=${sPgs.hasCanvas} compatDom=${sPgs.hasCompatDom}`
)
await shot('05-pgs-compat.png')

await setKind('ass')
await page.evaluate(() => window.__layerProbe.setComplete(false))
const sInc = await waitFor((x) => !x.hasCanvas && x.kind === 'ass', 8000)
check('sourceComplete=false 回退兼容层', !sInc.hasCanvas, `hasCanvas=${sInc.hasCanvas}`)
await shot('06-incomplete-compat.png')
await page.evaluate(() => window.__layerProbe.setComplete(true))
const sBack = await waitFor((x) => x.hasCanvas, 20000)
check('恢复定型后重建 libass', sBack.hasCanvas, `canvas=${JSON.stringify(sBack.canvasRect)}`)

// ── 5. 性能：普通 ASS vs 20 条同屏高密度 ────────────────────
const busy0 = await mainThreadBusyMs()
const perfNormal = await page.evaluate(() => window.__layerProbe.perf(3))
const busyNormal = (await mainThreadBusyMs()) - busy0

await page.evaluate(() => window.__layerProbe.setDense(true))
await waitFor((x) => x.dense && x.hasCanvas, 20000)
await page.evaluate(() => window.__layerProbe.seek(0.3))
const busy1 = await mainThreadBusyMs()
const perfDense = await page.evaluate(() => window.__layerProbe.perf(3))
const busyDense = (await mainThreadBusyMs()) - busy1

const dropRatio = (p) => (p.videoFrames > 0 ? (p.droppedFrames / p.videoFrames) * 100 : 0)
const fmt = (p, busy) =>
  `${p.fps}fps p50=${p.p50}ms p95=${p.p95}ms max=${p.max}ms jank=${p.jank} ` +
  `视频帧=${p.videoFrames} 丢帧=${p.droppedFrames}(${dropRatio(p).toFixed(1)}%) 主线程=${Math.round(busy)}ms/3s`
console.log(`  普通 ASS：${fmt(perfNormal, busyNormal)}`)
console.log(`  高密度（20 条同屏）：${fmt(perfDense, busyDense)}`)
check(
  '高密度帧率不低于普通轨的 90%',
  perfDense.fps >= perfNormal.fps * 0.9,
  `${perfDense.fps} vs ${perfNormal.fps} fps`
)
check('高密度无单帧卡顿 > 100ms', perfDense.max < 100, `max ${perfDense.max}ms`)
// 合成视频是 30fps VP9 + headless 软解，基线本身就会丢帧（实测 20%+），
// 所以这里只能判断「字幕没有额外加剧丢帧」，绝对值在 headless 下没有意义。
check(
  '高密度不加剧视频丢帧（相对基线 +5pp 内）',
  dropRatio(perfDense) <= dropRatio(perfNormal) + 5,
  `基线 ${dropRatio(perfNormal).toFixed(1)}% → 高密度 ${dropRatio(perfDense).toFixed(1)}%`
)
check('高密度主线程占用 < 50%', busyDense < 1500, `${Math.round(busyDense)}ms / 3000ms`)
await page.evaluate(() => window.__layerProbe.setDense(false))
await shot('07-dense.png')

// ── 6. 网络与运行期错误 ────────────────────────────────────
check('无失败请求 / 运行期报错', problems.length === 0, problems.slice(0, 4).join(' | ') || 'clean')

await browser.close()
if (vite) vite.kill()

const failed = results.filter(([, ok]) => !ok)
console.log(
  `\n${results.length - failed.length}/${results.length} 通过` +
    (failed.length ? `，失败：${failed.map(([n]) => n).join('、')}` : '')
)
console.log(`截图：${OUT_DIR}`)
process.exit(failed.length ? 1 : 0)
