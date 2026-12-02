#!/usr/bin/env node
// 段落级压缩：注释块保留首段与含约束信息的段落，删掉纯论证段。
// 只处理注释，不碰代码。
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'

const ROOTS = ['backend-go/internal', 'backend-go/cmd']
const WRITE = process.argv.includes('--write')

// 出现这些词说明该段含有约束或边界条件，必须保留
const KEEP = /(必须|不能|不可|只在|仅在|否则|顺序|调用方|禁止|不要|确保|兼容|回退|默认|上限|超时|锁|并发|幂等|为空|nil)/
// 这类段落是纯解释，可删
const DROP = /^\/\/\s*(为什么|之所以|另外|顺带|补充|代价|换句话说|简单来说)/

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (extname(p) === '.go' && !name.endsWith('_test.go')) out.push(p)
  }
  return out
}

function isComment(line) {
  return line.trim().startsWith('//')
}

function isBlankComment(line) {
  return /^\s*\/\/\s*$/.test(line)
}

const stats = { files: 0, touched: 0, dropped: 0 }

for (const root of ROOTS) {
  for (const file of walk(root)) {
    if (file.includes('/piik/')) continue
    stats.files++
    const lines = readFileSync(file, 'utf8').split('\n')
    const out = []
    let i = 0
    let changed = false
    while (i < lines.length) {
      if (!isComment(lines[i])) {
        out.push(lines[i++])
        continue
      }
      // 收集一个注释块
      const start = i
      while (i < lines.length && isComment(lines[i])) i++
      const block = lines.slice(start, i)
      if (block.length < 5) {
        out.push(...block)
        continue
      }
      // 按空注释行切段
      const paras = []
      let cur = []
      for (const l of block) {
        if (isBlankComment(l)) {
          if (cur.length) paras.push(cur)
          cur = []
        } else cur.push(l)
      }
      if (cur.length) paras.push(cur)
      if (paras.length < 2) {
        out.push(...block)
        continue
      }
      const kept = [paras[0]]
      for (const p of paras.slice(1)) {
        const text = p.join('\n')
        const bullet = p.some((l) => /^\s*\/\/\s+[-*]\s/.test(l))
        if (bullet || KEEP.test(text) || !DROP.test(p[0])) {
          kept.push(p)
        } else {
          stats.dropped += p.length
          changed = true
        }
      }
      if (kept.length === paras.length) {
        out.push(...block)
        continue
      }
      const merged = []
      kept.forEach((p, idx) => {
        if (idx > 0) merged.push(indentOf(p[0]) + '//')
        merged.push(...p)
      })
      out.push(...merged)
    }
    if (changed) {
      stats.touched++
      if (WRITE) writeFileSync(file, out.join('\n'))
    }
  }
}

function indentOf(line) {
  return line.match(/^\s*/)[0]
}

console.log(JSON.stringify(stats, null, 2))
if (!WRITE) console.log('dry-run，加 --write 才会落盘')
