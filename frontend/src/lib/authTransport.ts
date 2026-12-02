/**
 * 鉴权传输层：HTTPS 用 httpOnly cookie（浏览器自动携带），HTTP 用 localStorage token + Authorization 头。
 * HTTPS 不读本地 token；HTTP 不依赖 cookie（跨站 http cookie 需 Secure，无法设置）
 */

/** Bearer token 存储 key，仅 HTTP 场景使用 */
const ACCESS_TOKEN_KEY = 'zviewer-access-token'
const REFRESH_TOKEN_KEY = 'zviewer-refresh-token'

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStored(key: string, value: string): void {
  try {
    if (value) {
      localStorage.setItem(key, value)
    } else {
      localStorage.removeItem(key)
    }
  } catch {
    // ignore
  }
}

/** 当前页面是否为 HTTPS 上下文（反向代理终止 TLS 后浏览器视角仍为 https） */
export function isHttpsContext(): boolean {
  return typeof window !== 'undefined' && window.location.protocol === 'https:'
}

export function getAccessToken(): string {
  return readStored(ACCESS_TOKEN_KEY) || ''
}

/**
 * 本地 JWT 是否临近过期：payload.exp 只用于过期判断，不做签名验证。
 * 供播放器在媒体请求 401 时触发 refresh；无 token 或无法解析时返回 false
 */
export function isAccessTokenExpired(): boolean {
  const token = getAccessToken()
  if (!token) return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const payload = JSON.parse(atob(base64)) as { exp?: unknown }
    if (typeof payload.exp !== 'number') return false
    // 提前 3 秒视为过期，覆盖拉流片段期间的过期
    return Date.now() >= payload.exp * 1000 - 3000
  } catch {
    return false
  }
}

export function getRefreshToken(): string {
  return readStored(REFRESH_TOKEN_KEY) || ''
}

/** 保存 token，HTTPS 场景下调用无副作用 */
export function saveAuthTokens(
  accessToken?: string,
  refreshToken?: string
): void {
  if (accessToken) writeStored(ACCESS_TOKEN_KEY, accessToken)
  if (refreshToken) writeStored(REFRESH_TOKEN_KEY, refreshToken)
}

/** 清除 token */
export function clearAuthTokens(): void {
  writeStored(ACCESS_TOKEN_KEY, '')
  writeStored(REFRESH_TOKEN_KEY, '')
}

/** REST 鉴权头：HTTPS 返回空，HTTP 附加 Bearer 头 */
export function buildAuthHeaders(): Record<string, string> {
  if (isHttpsContext()) return {}
  const token = getAccessToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/** socket.io 握手鉴权：HTTPS 返回空（cookie 自动携带），HTTP 传 token / refreshToken */
export function buildSocketAuth(): Record<string, string> {
  if (isHttpsContext()) return {}
  const token = getAccessToken()
  const refreshToken = getRefreshToken()
  return token ? { token, ...(refreshToken ? { refreshToken } : {}) } : {}
}
