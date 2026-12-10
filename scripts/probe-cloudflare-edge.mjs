#!/usr/bin/env node
/**
 * Cloudflare 边缘 IP 优选探测（针对 trycloudflare 临时隧道地址）
 *
 * 背景：Cloudflare 是 anycast，任意边缘 IP 都能接任意 zone；所以把
 * `xxx.trycloudflare.com` 解析到某个更优的边缘 IP，就能绕开本地 DNS
 * 给出的那条线路。这个脚本只做测量：对一组候选边缘 IP 并发握手 + 取首字节，
 * 给出延迟/成功率排名和可直接粘贴的 hosts 行。
 *
 * 用法：
 *   node scripts/probe-cloudflare-edge.mjs https://abc-def.trycloudflare.com
 *   node scripts/probe-cloudflare-edge.mjs https://abc-def.trycloudflare.com --path /health
 *   node scripts/probe-cloudflare-edge.mjs https://abc-def.trycloudflare.com --ip 104.16.1.1,172.64.1.1
 *   node scripts/probe-cloudflare-edge.mjs ... --json
 *
 * 注意：
 * - 测的是「运行本脚本的这台机器」到各边缘的延迟，不是观众那台机器；
 *   同一运营商/同省才有参考价值，跨网要各测各的。
 * - hosts 需要管理员权限，且 IP 会漂移；测完再写。
 * - /health 是 ZViewer 自己的健康接口，隧道地址直接带它即可。
 */
import https from 'node:https'
import dns from 'node:dns/promises'
import { performance } from 'node:perf_hooks'

/** 覆盖 Cloudflare 各 anycast 段的一批常见边缘地址（优选列表里的常客） */
const SEED_IPS = [
  '104.16.0.1', '104.16.64.1', '104.16.128.1', '104.16.200.1',
  '104.17.0.1', '104.17.128.1', '104.18.0.1', '104.18.128.1',
  '104.19.0.1', '104.19.128.1', '104.20.0.1', '104.20.128.1',
  '104.21.0.1', '104.21.128.1', '104.22.0.1', '104.22.128.1',
  '104.23.0.1', '104.23.128.1', '104.24.0.1', '104.24.192.1',
  '104.25.0.1', '104.25.192.1', '104.26.0.1', '104.26.128.1',
  '104.27.0.1', '104.27.192.1',
  '172.64.0.1', '172.64.128.1', '172.66.0.1', '172.66.128.1',
  '172.66.192.1', '172.67.0.1', '172.67.128.1', '172.67.192.1',
  '172.68.0.1', '172.68.128.1',
  '162.159.0.1', '162.159.128.1', '162.159.192.1',
  '173.245.48.1', '103.21.244.1', '103.22.200.1', '103.31.4.1',
  '141.101.64.1', '108.162.192.1', '190.93.240.1', '188.114.96.1',
  '197.234.240.1', '198.41.128.1',
]

const ATTEMPTS = 2
const TIMEOUT_MS = 1500
/** 默认线路单独给宽一点的超时，避免把「慢」误判成「失败」 */
const BASELINE_TIMEOUT_MS = 5000
const CONCURRENCY = 24
const TOP = 5
/** 首轮过后进入复测的候选数：首轮只打一发，进榜的再打两次确认稳定 */
const VERIFY_LIMIT = 10

function parseArgs(argv) {
  const args = { target: '', path: '/health', json: false, extra: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') args.json = true
    else if (arg === '--path') args.path = argv[++i] || args.path
    else if (arg === '--ip') {
      args.extra.push(
        ...(argv[++i] || '')
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
      )
    } else if (!args.target && !arg.startsWith('--')) args.target = arg
  }
  return args
}

/** 单次探测：TCP + TLS（SNI 固定为隧道域名）+ 首字节，返回毫秒 */
function probe(ip, host, path, timeout = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const req = https.request(
      {
        host: ip,
        servername: host,
        port: 443,
        path,
        method: 'GET',
        headers: {
          Host: host,
          'User-Agent': 'ZViewerEdgeProbe/1.0',
          'Cache-Control': 'no-cache',
          Connection: 'close',
        },
        timeout,
        // 证书按域名校验，IP 只是拨号目标
        rejectUnauthorized: true,
      },
      (res) => {
        const ttfb = performance.now() - started
        res.resume()
        res.on('end', () => {
          const ok = res.statusCode >= 200 && res.statusCode < 400
          resolve({ ip, ms: ttfb, status: res.statusCode, ok })
        })
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

async function measure(ip, host, path, attempts = ATTEMPTS, timeout = TIMEOUT_MS) {
  let best = Infinity
  let status = 0
  let failures = 0
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await probe(ip, host, path, timeout)
      status = r.status
      if (r.ok) best = Math.min(best, r.ms)
      else failures++
    } catch {
      failures++
    }
  }
  return {
    ip,
    ok: best !== Infinity,
    ms: best === Infinity ? null : Math.round(best),
    status,
    failures,
    attempts,
  }
}

async function pool(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.target) {
    console.error('用法：node scripts/probe-cloudflare-edge.mjs https://xxx.trycloudflare.com [--path /health] [--ip a,b] [--json]')
    process.exit(2)
  }
  let host
  try {
    host = new URL(args.target.includes('://') ? args.target : `https://${args.target}`).hostname
  } catch {
    console.error('地址无法解析：' + args.target)
    process.exit(2)
  }

  let resolved = []
  try {
    resolved = (await dns.resolve4(host)).map((ip) => ip.trim())
  } catch {
    // 解析失败不致命：候选里仍有种子地址
  }
  const ips = [...new Set([...resolved, ...args.extra, ...SEED_IPS])]

  const started = Date.now()
  // 首轮每 IP 打一发，避免扫描阶段被超时拖长；进榜的再复测两次确认稳定
  const firstPass = await pool(ips, CONCURRENCY, (ip) =>
    measure(ip, host, args.path, 1)
  )
  const shortlist = firstPass
    .filter((r) => r.ok)
    .sort((a, b) => a.ms - b.ms)
    .slice(0, VERIFY_LIMIT)
  const verified = await pool(shortlist, 5, (r) =>
    measure(r.ip, host, args.path, ATTEMPTS)
  )
  const rest = firstPass.filter((r) => !r.ok)
  const rows = [...verified, ...rest]
  // 默认线路用更宽的超时单独复核一次，用来对照「优选」到底快多少
  const baselineRow = resolved.length
    ? await measure(resolved[0], host, args.path, 2, BASELINE_TIMEOUT_MS)
    : null
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)

  const okRows = rows.filter((r) => r.ok).sort((a, b) => a.ms - b.ms)
  const failRows = rows.filter((r) => !r.ok)

  if (args.json) {
    console.log(
      JSON.stringify(
        { host, path: args.path, dns: resolved, best: okRows.slice(0, TOP), failed: failRows.length, elapsed },
        null,
        2
      )
    )
    return
  }

  console.log(`目标域名：${host}   探测路径：${args.path}   候选：${ips.length} 个   耗时：${elapsed}s`)
  console.log(`本机 DNS 解析：${resolved.length ? resolved.join(', ') : '失败'}`)
  if (baselineRow) {
    console.log(
      baselineRow.ok
        ? `系统默认线路首字节：${baselineRow.ms} ms`
        : '系统默认线路：探测失败'
    )
  }
  console.log('')
  console.log('排名  IP                首字节   状态  失败/尝试')
  console.log('----  ----------------  -------  ----  ---------')
  okRows.slice(0, TOP).forEach((r, i) => {
    console.log(
      `${String(i + 1).padStart(4)}  ${r.ip.padEnd(16)}  ${String(r.ms).padStart(5)}ms  ${String(r.status).padStart(4)}  ${r.failures}/${r.attempts}`
    )
  })
  console.log('')
  console.log(
    `首轮可用 ${firstPass.filter((r) => r.ok).length} / 不可用 ${firstPass.filter((r) => !r.ok).length}（不可用多为该 IP 不服务此域名）`
  )
  if (okRows.length) {
    console.log('')
    console.log('最优 IP 写 hosts（需管理员权限，换网络/IP 漂移后重测）：')
    console.log(`  ${okRows[0].ip}  ${host}`)
    if (okRows.length > 1) {
      console.log('备选：' + okRows.slice(1, TOP).map((r) => `${r.ip}(${r.ms}ms)`).join('  '))
    }
    console.log('')
    console.log('提示：这只优化「观众 → Cloudflare 边缘」这一段；隧道本身的跨境回源与免费版带宽没有变。')
  }
}

await main()
