/**
 * 独立窗口：桌面壳开原生窗口，浏览器开命名弹窗，移动端走应用内悬浮窗。
 * 桌面窗口是独立 WebView2 profile，拿不到主窗口 cookie，票据由 URL 传入并写入本地存储
 */

import { apiFetch, apiGet } from '@/lib/api'
import { saveAuthTokens } from '@/lib/authTransport'

export interface DesktopCapabilities {
  available: boolean
  sameMachine: boolean
  reason?: string
}

const UNAVAILABLE: DesktopCapabilities = {
  available: false,
  sameMachine: false,
}

let capabilitiesCache: Promise<DesktopCapabilities> | null = null

/** 查询能否唤起桌面窗口，结果（含失败）缓存 */
export function getDesktopCapabilities(
  force = false
): Promise<DesktopCapabilities> {
  if (!force && capabilitiesCache) return capabilitiesCache
  capabilitiesCache = (async () => {
    try {
      const { data, ok } = await apiGet<{
        available?: boolean
        sameMachine?: boolean
        reason?: string
      }>('/api/desktop/capabilities')
      if (!ok || !data) return UNAVAILABLE
      return {
        available: data.available === true,
        sameMachine: data.sameMachine === true,
        reason: data.reason,
      }
    } catch {
      return UNAVAILABLE
    }
  })()
  return capabilitiesCache
}

/** 让桌面端开独立窗口，返回是否成功 */
async function postDesktopWindow(
  endpoint: string,
  roomId: string
): Promise<boolean> {
  if (!roomId) return false
  try {
    const caps = await getDesktopCapabilities()
    if (!caps.available) return false
    const res = await apiFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId }),
    })
    return res.ok
  } catch {
    return false
  }
}

/** 打开桌面评论窗口，返回是否成功 */
export function openDesktopCommentsWindow(roomId: string): Promise<boolean> {
  return postDesktopWindow('/api/desktop/comments-window', roomId)
}

/** 打开桌面角色窗口（透明、可置顶的 Live2D 浮层） */
export function openDesktopLive2DWindow(roomId: string): Promise<boolean> {
  return postDesktopWindow('/api/desktop/live2d-window', roomId)
}

/** 评论窗口路由，仅浏览器弹窗用；桌面壳 URL 由后端拼 */
export function commentsWindowHref(roomId: string): string {
  return `/room/${encodeURIComponent(roomId)}/comments-window`
}

/** 角色窗口路由，浏览器弹窗用 */
export function live2DWindowHref(roomId: string): string {
  return `/room/${encodeURIComponent(roomId)}/live2d-window`
}

/** 是否跑在桌面壳的 WebView2 里；其 window.open 依赖壳接管，可能开不出窗口 */
export function isWebView2Host(): boolean {
  if (typeof window === 'undefined') return false
  const chrome = (window as unknown as { chrome?: { webview?: unknown } })
    .chrome
  return Boolean(chrome && chrome.webview)
}

/** 评论弹窗尺寸 */
const COMMENTS_POPUP_WIDTH = 460
const COMMENTS_POPUP_HEIGHT = 720
/** 角色弹窗尺寸，按视口高度等比缩放 */
const LIVE2D_POPUP_WIDTH = 420
const LIVE2D_POPUP_HEIGHT = 560
/** 命名窗口：同名重复打开会复用而非新开，切房间时跟随换房间 */
const COMMENTS_POPUP_NAME = 'zviewer-comments-window'
const LIVE2D_POPUP_NAME = 'zviewer-live2d-window'

/** 浏览器弹窗须在点击的同步流程中调用，await 后调用会被弹窗拦截 */
function openPopupWindow(
  href: string,
  name: string,
  width: number,
  height: number
): Window | null {
  if (typeof window === 'undefined') return null
  try {
    return window.open(
      `${window.location.origin}${href}`,
      name,
      `popup=yes,width=${width},height=${height}`
    )
  } catch {
    return null
  }
}

/** 浏览器独立评论小窗，返回 null 表示被弹窗拦截 */
export function openCommentsBrowserWindow(roomId: string): Window | null {
  if (!roomId) return null
  return openPopupWindow(
    commentsWindowHref(roomId),
    COMMENTS_POPUP_NAME,
    COMMENTS_POPUP_WIDTH,
    COMMENTS_POPUP_HEIGHT
  )
}

/** 浏览器独立角色窗口，命名窗口复用 */
export function openLive2DBrowserWindow(roomId: string): Window | null {
  if (!roomId) return null
  return openPopupWindow(
    live2DWindowHref(roomId),
    LIVE2D_POPUP_NAME,
    LIVE2D_POPUP_WIDTH,
    LIVE2D_POPUP_HEIGHT
  )
}

/** 桌面窗口首帧前执行：仅在 desktopWindow=1 时把 URL 票据写入本地存储 */
export function bootstrapDesktopWindowAuth(): boolean {
  if (typeof window === 'undefined') return false
  const params = new URLSearchParams(window.location.search)
  if (params.get('desktopWindow') !== '1') return false
  const token = params.get('desktopToken') ?? ''
  const refresh = params.get('desktopRefresh') ?? ''
  if (!token) return false
  saveAuthTokens(token, refresh || undefined)

  // 票据已写入本地存储，从地址栏清除
  params.delete('desktopToken')
  params.delete('desktopRefresh')
  const query = params.toString()
  const next = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
  try {
    window.history.replaceState(null, '', next)
  } catch {
    // history 不可用时忽略，票据已写入本地存储
  }
  return true
}
