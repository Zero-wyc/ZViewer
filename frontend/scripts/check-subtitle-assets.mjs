// 字幕资源的构建期体检。
//
// 为什么需要它：libass 在 wasm 里拿不到系统字体，**字体缺失时整片字幕不渲染**
// （不是豆腐块），而且这类故障只在真机加载字幕时才暴露。所以把两个最容易
// 静默坏掉的点放到构建期硬校验：
//
//   1. 字幕字体必须存在且不超过体积预算（误提交 8MB 全量字库会让首次加载变慢）；
//   2. 产物里必须有 jassub 的 wasm，且默认渲染器依赖的 hashed 资源都落到了 /assets。
//
// 由 npm 的 postbuild 在 precompress 之后调用；dist 不存在时只校验源码侧资源。

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const FRONTEND = join(here, '..')
const PUBLIC = join(FRONTEND, 'public')
const DIST = join(FRONTEND, 'dist')

/** 字幕字体：体积预算 2.6MB（当前子集 1.95MB：GB2312 + Big5 一级） */
const FONT_REL = 'fonts/NotoSansSC-Regular.subset.woff2'
const FONT_BUDGET = 2.6 * 1024 * 1024
/** 字体的再生成入口，报错时直接指路 */
const REGEN_HINT =
  'python -m pip install fonttools brotli && python scripts/build-subtitle-font.py <NotoSansSC-Regular.otf>'

const problems = []
const warnings = []

const mb = (n) => `${(n / 1048576).toFixed(2)}MB`

// ── 1. 源码侧字体 ────────────────────────────────────────────
const fontPath = join(PUBLIC, FONT_REL)
if (!existsSync(fontPath)) {
  problems.push(`缺少字幕字体 ${FONT_REL}（重新生成：${REGEN_HINT}）`)
} else {
  const size = statSync(fontPath).size
  if (size > FONT_BUDGET) {
    problems.push(
      `字幕字体 ${mb(size)} 超出预算 ${mb(FONT_BUDGET)}，应重新生成子集（${REGEN_HINT}）`
    )
  } else {
    console.log(`[subtitle-assets] 字体 ${FONT_REL} ${mb(size)} ✓`)
  }
}

// ── 2. 产物侧资源 ────────────────────────────────────────────
if (!existsSync(DIST)) {
  console.log('[subtitle-assets] dist 不存在，跳过产物校验（请先 vite build）')
} else {
  const assetsDir = join(DIST, 'assets')
  const files = existsSync(assetsDir) ? readdirSync(assetsDir) : []

  const wasmFiles = files.filter((f) => /^jassub-worker.*\.wasm$/.test(f))
  if (wasmFiles.length === 0) {
    problems.push('dist/assets 里没有 jassub-worker*.wasm，libass 会在运行时 404')
  } else {
    // 现代/兼容两份 wasm 都必须有：JASSUB 按浏览器是否支持 SIMD 二选一
    const hasModern = wasmFiles.some((f) => f.includes('modern'))
    const hasLegacy = wasmFiles.some((f) => !f.includes('modern'))
    if (!hasModern || !hasLegacy) {
      warnings.push(
        `只找到 ${wasmFiles.join(', ')}，SIMD/非 SIMD 各需一份，旧浏览器可能无法初始化`
      )
    }
    for (const f of wasmFiles) {
      const full = join(assetsDir, f)
      const br = `${full}.br`
      if (existsSync(br)) {
        console.log(
          `[subtitle-assets] ${f} ${mb(statSync(full).size)} → br ${mb(statSync(br).size)} ✓`
        )
      } else if (process.env.SKIP_PRECOMPRESS === '1') {
        warnings.push(`${f} 没有 .br（已跳过预压缩），首屏会多下约 ${mb(statSync(full).size)}`)
      } else {
        warnings.push(`${f} 没有 .br 副本，检查 precompress-assets.mjs 是否执行`)
      }
    }
  }

  const distFont = join(DIST, FONT_REL)
  if (!existsSync(distFont)) {
    problems.push(`dist 里没有 ${FONT_REL}，生产环境字幕会因缺字体整体不渲染`)
  }
  const license = join(DIST, 'fonts/OFL-NotoSansSC.txt')
  if (!existsSync(license)) {
    warnings.push('缺少 OFL 许可证副本，分发时需随字体附带 OFL-NotoSansSC.txt')
  }
}

for (const w of warnings) console.warn(`[subtitle-assets] 警告：${w}`)
if (problems.length > 0) {
  for (const p of problems) console.error(`[subtitle-assets] 失败：${p}`)
  process.exit(1)
}
console.log('[subtitle-assets] 通过')
