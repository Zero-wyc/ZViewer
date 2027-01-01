// ZViewer EasyTier 参数分发 · ESA 边缘函数（阿里云 ESA「函数和 Pages」）
//
// 部署位置：ESA 控制台 →「函数和 Pages」→ 创建（函数模板 / 自定义）→ 代码页签粘贴本文件
// 依赖：先在「KV 存储」创建命名空间 zviewer-easyshare，再在函数里用 EdgeKV({ namespace })
// 接口（共 2 个业务路由 + 1 个健康检查）：
//   PUT /v1/links/{id}   写一次密文，需 X-ZV-Ts + X-ZV-Sig（HMAC-SHA256），成功 204
//   GET /v1/links/{id}   读取密文（无鉴权，靠 id 不可枚举），命中 200 纯文本，否则 404
//   GET /healthz         返回 ok，不访问 KV
//
// 注意：把下面的 WRITE_SECRET 换成本机随机生成的 64 位十六进制串，桌面端配置同一个值。

const WRITE_SECRET = 'REPLACE_WITH_64_HEX'
const NAMESPACE = 'zviewer-easyshare'
const CT_RE = /^[A-Za-z0-9_-]{16,4096}$/
const MAX_SKEW_SECONDS = 300

const encoder = new TextEncoder()

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
}

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(text)))
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// 签名串：PUT\n/v1/links/{id}\n{ts}\n{sha256hex(body)}
async function verifySignature(request, path, bodyText) {
  const ts = request.headers.get('x-zv-ts') || ''
  const sig = (request.headers.get('x-zv-sig') || '').toLowerCase()
  const tsNumber = Number(ts)
  if (!Number.isInteger(tsNumber) || tsNumber <= 0) return false
  const now = Math.floor(Date.now() / 1000)
  if (Math.abs(now - tsNumber) > MAX_SKEW_SECONDS) return false
  const canonical = `PUT\n${path}\n${ts}\n${await sha256Hex(bodyText)}`
  const expected = await hmacHex(WRITE_SECRET, canonical)
  return timingSafeEqual(expected, sig)
}

export default {
  async fetch(request) {
    const url = new URL(request.url)
    const path = url.pathname

    if (request.method === 'GET' && path === '/healthz') {
      return new Response('ok', { headers: { 'cache-control': 'no-store' } })
    }

    const match = /^\/v1\/links\/([0-9a-f]{24})$/.exec(path)
    if (!match) return jsonResponse(404, { error: 'not_found' })
    const id = match[1]

    try {
      const edgeKV = new EdgeKV({ namespace: NAMESPACE })

      if (request.method === 'GET') {
        const value = await edgeKV.get(id, { type: 'text' })
        if (typeof value !== 'string' || value === '') {
          return jsonResponse(404, { error: 'not_found' })
        }
        return new Response(value, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      }

      if (request.method === 'PUT') {
        const bodyText = await request.text()
        if (!(await verifySignature(request, path, bodyText))) {
          return jsonResponse(401, { error: 'unauthorized' })
        }
        let payload
        try {
          payload = JSON.parse(bodyText)
        } catch {
          return jsonResponse(400, { error: 'bad_request' })
        }
        const ct = payload && typeof payload.ct === 'string' ? payload.ct : ''
        if (!CT_RE.test(ct)) return jsonResponse(400, { error: 'bad_request' })
        await edgeKV.put(id, ct)
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
      }

      return jsonResponse(405, { error: 'method_not_allowed' })
    } catch {
      return jsonResponse(500, { error: 'internal_error' })
    }
  },
}
