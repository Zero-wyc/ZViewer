/**
 * 统一 fetch 封装与后端地址配置中心。
 * apiFetch 自动带 credentials，401/403 时 refresh 一次并重试原请求，失败时把原响应交给调用方。
 * 自定义地址持久化在 localStorage：API_URL、SOCKET_URL、FLV_BASE_URL、RTMP_PORT。
 * 鉴权：HTTPS 用 httpOnly cookie，HTTP 用 Bearer 头（见 lib/authTransport.ts）
 */
import {
  getRefreshToken,
  saveAuthTokens,
  buildAuthHeaders,
} from './authTransport'
export {
  isHttpsContext,
  getAccessToken,
  getRefreshToken,
  saveAuthTokens,
  clearAuthTokens,
  buildAuthHeaders,
} from './authTransport'

const CUSTOM_API_URL_KEY = 'zviewer-custom-api-url'
const CUSTOM_SOCKET_URL_KEY = 'zviewer-custom-socket-url'
const CUSTOM_FLV_BASE_URL_KEY = 'zviewer-custom-flv-base-url'
const CUSTOM_RTMP_PORT_KEY = 'zviewer-custom-rtmp-port'

function readStored(key: string): string | null {
  try {
    const v = localStorage.getItem(key)
    return v ? v.trim().replace(/\/$/, '') : null
  } catch {
    return null
  }
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/$/, '')
}

/** 无协议前缀的域名补 http://，避免被当成相对路径或非法 scheme；相对路径与空值原样返回 */
function ensureProtocol(url: string): string {
  if (!url) return url
  if (url.startsWith('http://') || url.startsWith('https://')) return url
  if (url.startsWith('/')) return url
  return `http://${url}`
}

const rawApiUrl = normalizeUrl(import.meta.env.VITE_API_URL || '')
const rawSocketUrl = normalizeUrl(import.meta.env.VITE_SOCKET_URL || '')
const rawFlvBaseUrl = normalizeUrl(import.meta.env.VITE_FLV_BASE_URL || '')
const rawRtmpPort = (import.meta.env.VITE_RTMP_PORT || '3334').toString()

/** 从 localStorage 实时读取自定义值 */
function getStored(key: string): string | null {
  return readStored(key)
}

function computeApiUrl(): string {
  return ensureProtocol(
    normalizeUrl(
      getStored(CUSTOM_API_URL_KEY) || rawApiUrl || window.location.origin
    )
  )
}

function computeSocketUrl(): string {
  return ensureProtocol(
    normalizeUrl(
      getStored(CUSTOM_SOCKET_URL_KEY) || rawSocketUrl || computeApiUrl()
    )
  )
}

function computeFlvBaseUrl(): string {
  // 默认走相对路径 /live，由后端反代到媒体端口；显式配置时才用绝对地址
  return ensureProtocol(
    getStored(CUSTOM_FLV_BASE_URL_KEY) || rawFlvBaseUrl || ''
  )
}

function computeRtmpPort(): string {
  return getStored(CUSTOM_RTMP_PORT_KEY) || rawRtmpPort
}

/** REST API 地址（自定义 > 环境变量 > 页面 origin），模块加载时算一次；最新值用 getApiUrl() */
export let API_URL = computeApiUrl()

/** socket.io 信令地址，未单独设置时跟随 API_URL */
export let SOCKET_URL = computeSocketUrl()

/** HTTP-FLV 拉流地址，默认 '' 走后端反代的 /live，可显式设置绝对地址 */
export let FLV_BASE_URL = computeFlvBaseUrl()

/** 当前 RTMP 推流端口 */
export let RTMP_PORT = computeRtmpPort()

/** 实时读取 REST API 地址 */
export function getApiUrl(): string {
  return computeApiUrl()
}

/** 实时读取 socket.io 地址 */
export function getSocketUrl(): string {
  return computeSocketUrl()
}

/** 实时读取 FLV 拉流地址 */
export function getFlvBaseUrl(): string {
  return computeFlvBaseUrl()
}

/** 实时读取 RTMP 推流端口 */
export function getRtmpPort(): string {
  return computeRtmpPort()
}

/** RTMP 推流主机名：优先取自定义 API 地址的 hostname，否则用当前页面 hostname */
export function getRtmpHost(): string {
  const apiUrl = getApiUrl()
  try {
    const parsed = new URL(apiUrl)
    return parsed.hostname
  } catch {
    return window.location.hostname
  }
}

function setStored(key: string, value: string): void {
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

/** 自定义 API 地址，未设置返回空字符串 */
export function getCustomApiUrl(): string {
  return getStored(CUSTOM_API_URL_KEY) || ''
}

/** 设置自定义 API 地址，空字符串清除 */
export function setCustomApiUrl(url: string): void {
  const normalized = url ? ensureProtocol(normalizeUrl(url)) : ''
  setStored(CUSTOM_API_URL_KEY, normalized)
  API_URL = computeApiUrl()
  // socket 未单独配置时跟随 API 地址
  SOCKET_URL = computeSocketUrl()
}

/** 自定义 socket.io 地址 */
export function getCustomSocketUrl(): string {
  return getStored(CUSTOM_SOCKET_URL_KEY) || ''
}

/** 设置 socket.io 地址，空字符串恢复跟随 API_URL */
export function setCustomSocketUrl(url: string): void {
  const normalized = url ? ensureProtocol(normalizeUrl(url)) : ''
  setStored(CUSTOM_SOCKET_URL_KEY, normalized)
  SOCKET_URL = computeSocketUrl()
}

/** 自定义 FLV 拉流地址 */
export function getCustomFlvBaseUrl(): string {
  return getStored(CUSTOM_FLV_BASE_URL_KEY) || ''
}

/** 设置 FLV 拉流地址，空字符串恢复默认推断 */
export function setCustomFlvBaseUrl(url: string): void {
  const normalized = url ? ensureProtocol(normalizeUrl(url)) : ''
  setStored(CUSTOM_FLV_BASE_URL_KEY, normalized)
  FLV_BASE_URL = computeFlvBaseUrl()
}

/** 自定义 RTMP 推流端口 */
export function getCustomRtmpPort(): string {
  return getStored(CUSTOM_RTMP_PORT_KEY) || ''
}

/** 设置 RTMP 推流端口，空字符串恢复默认 */
export function setCustomRtmpPort(port: string): void {
  const normalized = port ? port.toString().trim() : ''
  setStored(CUSTOM_RTMP_PORT_KEY, normalized)
  RTMP_PORT = computeRtmpPort()
}

type RequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>
  /** 本次请求是否已重试过，防止无限循环 */
  _retried?: boolean
}

/**
 * 并发安全的 refresh：多个 401 只发一次 /api/auth/refresh。
 * 401/403 置位 sessionExpired 阻止反复续签，临时错误仍可重试；重新登录后重置。
 * 导出供播放器在媒体请求 401/403 时强制刷新（媒体请求不走 apiFetch）
 */
let inflightRefresh: Promise<boolean> | null = null
let sessionExpired = false

/** 登录成功后重置 session 过期状态 */
export function resetSessionExpired(): void {
  sessionExpired = false
}

export async function refreshAccessToken(): Promise<boolean> {
  // 已知过期时不再续签
  if (sessionExpired) return false
  if (inflightRefresh) return inflightRefresh

  inflightRefresh = (async () => {
    try {
      const refreshToken = getRefreshToken()
      const res = await fetch(`${getApiUrl()}/api/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        // 跨站 HTTP 下 cookie 不可用，改由 body 携带 refresh token
        body: refreshToken ? JSON.stringify({ refreshToken }) : undefined,
      })

      // 成功后后端已下发新 cookie
      if (res.ok) {
        const data = (await res.json()) as {
          success?: boolean
          accessToken?: string
          user?: unknown
        }
        if (data.success) {
          // 跨站 HTTP 下 Bearer token 需显式保存
          if (data.accessToken) saveAuthTokens(data.accessToken)
          return true
        }
      }

      // 仅 401/403 停止续签，临时失败允许上层重试
      if (res.status === 401 || res.status === 403) sessionExpired = true
      return false
    } catch {
      // 网络错误交给上层重试
      return false
    } finally {
      inflightRefresh = null
    }
  })()

  return inflightRefresh
}

/** 游客身份信息（与后端 /api/auth/guest 的 user 字段一致） */
export interface GuestIdentity {
  id: string
  username: string
  role: string
  status?: 'active' | 'pending'
  avatar?: string | null
}

export interface GuestSession {
  accessToken?: string
  refreshToken?: string
  user: GuestIdentity
}

/** 游客申请失败后冷却 10 秒，期间返回 null（多个 socket 会同时触发降级） */
const GUEST_RETRY_COOLDOWN_MS = 10_000

let inflightGuestSession: Promise<GuestSession | null> | null = null
let guestCooldownUntil = 0

/**
 * 申请游客身份：并发去重，成功后同时保存 refresh token，失败后冷却 10 秒。
 * force=true 跳过冷却（首屏引导用）
 */
export async function ensureGuestSession(
  force = false
): Promise<GuestSession | null> {
  if (inflightGuestSession) return inflightGuestSession
  if (!force && Date.now() < guestCooldownUntil) return null

  inflightGuestSession = (async () => {
    try {
      const res = await apiFetch('/api/auth/guest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      if (!res.ok) {
        guestCooldownUntil = Date.now() + GUEST_RETRY_COOLDOWN_MS
        return null
      }
      const data = (await res.json()) as {
        success?: boolean
        user?: GuestIdentity
        accessToken?: string
        refreshToken?: string
      }
      if (!data.success || !data.user) {
        guestCooldownUntil = Date.now() + GUEST_RETRY_COOLDOWN_MS
        return null
      }
      if (data.accessToken) {
        saveAuthTokens(data.accessToken, data.refreshToken)
      }
      // 新凭据到手，重置过期标记
      resetSessionExpired()
      guestCooldownUntil = 0
      return {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        user: data.user,
      }
    } catch {
      guestCooldownUntil = Date.now() + GUEST_RETRY_COOLDOWN_MS
      return null
    } finally {
      inflightGuestSession = null
    }
  })()

  return inflightGuestSession
}

/** 统一 API fetch，返回原生 Response；401/403 自动 refresh 并重试一次 */ export async function apiFetch(
  input: string | URL,
  options: RequestOptions = {}
): Promise<Response> {
  const { _retried, headers, ...rest } = options

  // 相对路径拼上实时读取的 API 地址
  const currentApiUrl = getApiUrl()
  const url =
    typeof input === 'string' && input.startsWith('/')
      ? `${currentApiUrl}${input}`
      : input

  const res = await fetch(url, {
    // API 响应不走 HTTP 缓存：反代可能覆盖后端的 no-store，把结果缓存一小时
    // 调用方仍可通过 options.cache 覆盖
    cache: 'no-store',
    ...rest,
    credentials: 'include',
    headers: {
      ...(headers || {}),
      // HTTPS 走 cookie，HTTP 走 Bearer 头
      ...buildAuthHeaders(),
    },
  })

  // 401/403 时 refresh 后重试一次
  if ((res.status === 401 || res.status === 403) && !_retried) {
    const ok = await refreshAccessToken()
    if (ok) {
      // 标记 _retried 防止再次 refresh
      return apiFetch(input, { ...options, _retried: true })
    }
    // 失败时保留原响应交业务层
  }

  return res
}

/** 发起 GET 并解析 JSON，非 JSON 响应 data 为 null */
export async function apiGet<T = unknown>(
  url: string,
  options?: RequestOptions
): Promise<{
  data: T | null
  ok: boolean
  status: number
  response: Response
}> {
  const res = await apiFetch(url, { ...options, method: 'GET' })
  let data: T | null = null
  try {
    data = (await res.json()) as T
  } catch {
    // 非 JSON 响应，如 204
  }
  return { data, ok: res.ok, status: res.status, response: res }
}

/** 解析 JSON 体，非 JSON（如 SPA 回退 HTML、502 页面）返回 fallback */
export async function safeJson<T>(res: Response, fallback: T): Promise<T> {
  try {
    return (await res.json()) as T
  } catch (err) {
    console.error('[safeJson] JSON parse failed:', err)
    return fallback
  }
}

/** 发起 POST 并解析 JSON */
export async function apiPost<T = unknown>(
  url: string,
  body?: unknown,
  options?: RequestOptions
): Promise<{
  data: T | null
  ok: boolean
  status: number
  response: Response
}> {
  const res = await apiFetch(url, {
    ...options,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers || {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let data: T | null = null
  try {
    data = (await res.json()) as T
  } catch {
  }
  return { data, ok: res.ok, status: res.status, response: res }
}
