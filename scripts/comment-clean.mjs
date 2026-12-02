#!/usr/bin/env node
// 后端注释清理器：只改注释行，不动代码。
// 处理四类问题：装饰性分隔线、破折号解释从句、"兜底/注意"等口语化措辞、
// 与 Node 原实现的对照说明。
import { readFileSync, writeFileSync } from 'node:fs'
import { readdirSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'

const ROOTS = ['backend-go/internal', 'backend-go/cmd']
const EXCLUDE = ['/piik/']
const WRITE = process.argv.includes('--write')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (extname(p) === '.go' && !name.endsWith('_test.go')) out.push(p)
  }
  return out
}

const stats = { files: 0, touched: 0, sep: 0, dash: 0, fallback: 0, node: 0, notice: 0, bold: 0 }

function cleanComment(text) {
  let s = text
  const before = s

  // 1. 装饰性分隔线：// ------ 标题 ------ → // 标题
  const sep = s.match(/^(\s*)\/\/\s*[-=*_]{3,}\s*(.*?)\s*[-=*_]{3,}\s*$/)
  if (sep) {
    const title = sep[2].trim()
    if (!title) {
      stats.sep++
      return null
    }
    stats.sep++
    s = `${sep[1]}// ${title}`
  }
  if (/^\s*\/\/\s*[-=*_]{3,}\s*$/.test(s)) {
    stats.sep++
    return null
  }

  // 2. 破折号解释从句 → 逗号
  if (s.includes('——')) {
    stats.dash++
    s = s.replace(/——/g, '，')
  }

  // 3. 与 Node 原实现的对照：只删自成一句的括号说明，避免割裂主句
  const nodePatterns = [
    /\s*[（(]与 Node 一致[）)]/g,
    /\s*[（(]与 Node 侧一致[）)]/g,
    /\s*[（(]复刻[^）)]*[）)]/g,
  ]
  for (const re of nodePatterns) {
    if (re.test(s)) {
      stats.node++
      s = s.replace(re, '')
    }
  }

  // 2.5 去掉注释里的 Markdown 加粗，代码注释不需要排版强调
  if (s.includes('**')) {
    stats.bold++
    s = s.replace(/\*\*/g, '')
  }

  // 4. 口语化措辞
  if (/兜底/.test(s)) {
    stats.fallback++
    s = s
      .replace(/按\s*([^\s，。）)]+)\s*兜底/g, '默认取 $1')
      .replace(/兜底值/g, '默认值')
      .replace(/兜底文案/g, '默认文案')
      .replace(/兜底处理/g, '默认处理')
      .replace(/兜底/g, '默认')
  }
  if (/\/\/\s*(注意|重要|提醒)：/.test(s)) {
    stats.notice++
    s = s.replace(/\/\/\s*(注意|重要|提醒)：\s*/, '// ')
  }

  // 5. 标点收尾修正（只在句末，不动行尾逗号：注释可能跨行成句）
  s = s.replace(/，，+/g, '，').replace(/，。/g, '。')

  return s === before ? before : s
}

for (const root of ROOTS) {
  for (const file of walk(root)) {
    if (EXCLUDE.some((x) => file.includes(x))) continue
    stats.files++
    const src = readFileSync(file, 'utf8')
    const lines = src.split('\n')
    let changed = false
    const out = []
    for (const line of lines) {
      if (!line.trim().startsWith('//')) {
        out.push(line)
        continue
      }
      const cleaned = cleanComment(line)
      if (cleaned === null) {
        changed = true
        continue
      }
      if (cleaned !== line) changed = true
      out.push(cleaned)
    }
    if (changed) {
      stats.touched++
      if (WRITE) writeFileSync(file, out.join('\n'))
    }
  }
}

console.log(JSON.stringify(stats, null, 2))
if (!WRITE) console.log('dry-run，加 --write 才会落盘')
