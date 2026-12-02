#!/usr/bin/env node
/**
 * UI 一致性巡检：找出绕过组件库手写的控件，防止「又长出一套按钮」。
 *
 * 检查项：
 *  1. role="switch" 手写开关 —— 一律用 components/ui/Switch（--fail 时错误）
 *  2. 纯图标按钮（<button> 内含单个 svg/图标、带 aria-label）—— 建议 IconButton（提示）
 *  3. 每个文件的原生 <button> 数量 —— 超过阈值说明该文件在自建设计语言（提示）
 *
 * 用法：
 *   node scripts/check-ui-consistency.mjs           # 只报告
 *   node scripts/check-ui-consistency.mjs --fail    # 存在手写开关时返回 1（CI 用）
 *   node scripts/check-ui-consistency.mjs --json
 */
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const SRC = join(root, 'frontend', 'src')
const args = new Set(process.argv.slice(2))
const shouldFail = args.has('--fail')
const asJson = args.has('--json')

/** 这些文件本身就是控件实现，允许出现原生写法 */
const IMPLEMENTATIONS = new Set([
  'components/ui/Button.tsx',
  'components/ui/IconButton.tsx',
  'components/ui/Switch.tsx',
  'components/ui/Chip.tsx',
  'components/ui/Tabs.tsx',
  'components/ui/SegmentedToggle.tsx',
  'components/ui/FullscreenOverlay.tsx',
  'components/ui/CopyButton.tsx',
  'components/ui/InputPassword.tsx',
  'components/ui/InputNumber.tsx',
  'components/ui/Select.tsx',
  'components/ui/Dropdown.tsx',
  'components/ui/Slider.tsx',
  'components/ui/FontPicker.tsx',
  'components/ui/RequestNotification.tsx',
])

/** 单个文件原生按钮超过此数，说明还没用上组件库 */
const RAW_BUTTON_WARN = 8

const files = []
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue
      await walk(full)
      continue
    }
    if (entry.name.endsWith('.tsx')) files.push(full)
  }
}
await walk(SRC)

const handRolledSwitches = []
const iconOnlyButtons = []
const rawButtonHeavy = []

for (const file of files) {
  const rel = relative(SRC, file).split('\\').join('/')
  const src = await readFile(file, 'utf8')
  if (IMPLEMENTATIONS.has(rel)) continue

  // 手写开关：button + role="switch"
  const switchMatches = [...src.matchAll(/<button[\s\S]{0,400}?role="switch"/g)]
  for (const m of switchMatches) {
    const line = src.slice(0, m.index).split('\n').length
    handRolledSwitches.push(`${rel}:${line}`)
  }

  // 纯图标按钮：<button ... aria-label=...> 后紧跟单个自闭合图标
  const iconRe =
    /<button\b[^>]*aria-label=[^>]*>\s*<(?:[A-Z][A-Za-z0-9]*|[a-z]+)\b[^>]*\/>\s*<\/button>/g
  for (const m of src.matchAll(iconRe)) {
    const line = src.slice(0, m.index).split('\n').length
    iconOnlyButtons.push(`${rel}:${line}`)
  }

  const rawCount = (src.match(/<button\b/g) ?? []).length
  if (rawCount > RAW_BUTTON_WARN) rawButtonHeavy.push({ file: rel, count: rawCount })
}

rawButtonHeavy.sort((a, b) => b.count - a.count)

const report = {
  handRolledSwitches,
  iconOnlyButtons,
  rawButtonHeavy,
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const total = files.length
  console.log(`UI 一致性巡检：扫描 ${total} 个 tsx 文件\n`)

  console.log(`手写开关（应用 <Switch>）：${handRolledSwitches.length}`)
  for (const item of handRolledSwitches) console.log(`  ✗ ${item}`)

  console.log(`\n纯图标按钮（可用 <IconButton>）：${iconOnlyButtons.length}`)
  for (const item of iconOnlyButtons.slice(0, 20)) console.log(`  · ${item}`)
  if (iconOnlyButtons.length > 20)
    console.log(`  … 另有 ${iconOnlyButtons.length - 20} 处`)

  console.log(`\n原生按钮偏多的文件（>${RAW_BUTTON_WARN}）：${rawButtonHeavy.length}`)
  for (const item of rawButtonHeavy)
    console.log(`  · ${String(item.count).padStart(3)}  ${item.file}`)
}

if (shouldFail && handRolledSwitches.length > 0) process.exit(1)
