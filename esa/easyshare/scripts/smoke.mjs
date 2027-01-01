#!/usr/bin/env node
// ESA 参数分发冒烟：验证 /healthz、错误签名 401、正确签名 PUT 204、GET 可读与同步延迟。
//
// 用法：
//   node esa/easyshare/scripts/smoke.mjs <endpoint> <writeSecret> [id] [ct]
// 示例：
//   node esa/easyshare/scripts/smoke.mjs https://et.example.com 0123...cdef 0123456789abcdef01234567 AAAAAAAAAAAAAAAAAAAAAA
//
// endpoint 不带结尾斜杠；id 为 24 位小写十六进制（随便编一个测试用）；
// ct 需匹配 /^[A-Za-z0-9_-]{16,4096}$/（随便一串测试值即可）。

import { createHash, createHmac } from 'node:crypto'

const [endpointArg, secret, idArg, ctArg] = process.argv.slice(2)
if (!endpointArg || !secret) {
  console.error('用法: node smoke.mjs <endpoint> <writeSecret> [id] [ct]')
  process.exit(2)
}
const endpoint = endpointArg.replace(/\/+$/, '')
const id = idArg || '0123456789abcdef01234567'
const ct = ctArg || 'AAAAAAAAAAAAAAAAAAAAAA'
const path = `/v1/links/${id}`

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex')
const hmacHex = (text) =>
  createHmac('sha256', secret).update(text).digest('hex')

function sign(ts, body) {
  return hmacHex(`PUT\n${path}\n${ts}\n${sha256Hex(body)}`)
}

async function main() {
  let failed = false

  const health = await fetch(`${endpoint}/healthz`)
  console.log(`healthz -> ${health.status} ${await health.text()}`)
  if (health.status !== 200) failed = true

  const ts = Math.floor(Date.now() / 1000)
  const badPut = await fetch(`${endpoint}${path}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-zv-ts': String(ts),
      'x-zv-sig': '0'.repeat(64),
    },
    body: JSON.stringify({ ct }),
  })
  console.log(`bad-signature PUT -> ${badPut.status} (期望 401)`)
  if (badPut.status !== 401) failed = true

  const goodTs = Math.floor(Date.now() / 1000)
  const body = JSON.stringify({ ct })
  const putStarted = Date.now()
  const put = await fetch(`${endpoint}${path}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-zv-ts': String(goodTs),
      'x-zv-sig': sign(goodTs, body),
    },
    body,
  })
  console.log(`PUT -> ${put.status} (期望 204)`)
  if (put.status !== 204) {
    console.error('PUT 失败：检查 WRITE_SECRET 是否与函数代码一致、时间是否准确')
    process.exit(1)
  }

  const deadline = Date.now() + 90_000
  let attempt = 0
  let lastStatus = 0
  while (Date.now() < deadline) {
    attempt += 1
    const res = await fetch(`${endpoint}${path}`, {
      headers: { 'cache-control': 'no-cache' },
    })
    lastStatus = res.status
    const text = await res.text()
    if (res.status === 200) {
      const syncMs = Date.now() - putStarted
      console.log(
        `GET 第 ${attempt} 次命中 -> 200（与输入一致: ${
          text === ct
        }；PUT 到可读约 ${syncMs} ms）`
      )
      if (text !== ct) failed = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  if (lastStatus !== 200) {
    console.error(`90 秒内 GET 未命中（最后状态 ${lastStatus}）：Edge KV 同步延迟或函数未生效`)
    failed = true
  }

  if (failed) process.exit(1)
  console.log('冒烟通过')
}

main().catch((err) => {
  console.error('冒烟失败:', err)
  process.exit(1)
})
