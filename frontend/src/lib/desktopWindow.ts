/**
 * 「独立评论窗口」的前端接入（三条路径，按端选择）。
 *
 * - 电脑浏览器：`window.open` 开一个独立小窗（本文件 openCommentsBrowserWindow），
 *   与最早版本行为一致；
 * - ZViewer Desktop 桌面端：由壳开一个真正的无边框窗口（可置顶、可脱离标签页），
 *   能力由后端判定（见 backend-go/internal/api/desktopwindow.go）；
 * - 手机/平板：浏览器弹窗会被吞成新标签页甚至直接拦截，统一走应用内悬浮窗
 *   （store/commentFloatingStore.ts → components/CommentFloatingWindow.tsx）。
 *
 * 另一个职责是窗口内的登录态自举：桌面窗口是独立 WebView2 进程（独立 profile），
 * 拿不到主窗口的 httpOnly cookie，后端会把一组票据放进 URL，页面在首帧之前
 * 写进本地存储，后续请求走 Bearer（HTTP 通道）。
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

/** 查询当前页面能否唤起桌面端窗口（结果缓存，失败也缓存，避免每次点都请求）。 */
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

/** 让桌面端开一个独立窗口；成功返回 true，调用方据此决定是否回退。 */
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

/** 让桌面端打开独立评论窗口；成功返回 true，调用方据此决定是否回退浮层。 */
export function openDesktopCommentsWindow(roomId: string): Promise<boolean> {
  return postDesktopWindow('/api/desktop/comments-window', roomId)
}

/** 让桌面端打开独立角色窗口（透明、可置顶的 Live2D 浮层）。 */
export function openDesktopLive2DWindow(roomId: string): Promise<boolean> {
  return postDesktopWindow('/api/desktop/live2d-window', roomId)
}

/** 评论独立窗口的路由；桌面壳由后端另拼 URL，这里只给浏览器弹窗用 */
export function commentsWindowHref(roomId: string): string {
  return `/room/${encodeURIComponent(roomId)}/comments-window`
}

/** 角色独立窗口的路由（浏览器弹窗用） */
export function live2DWindowHref(roomId: string): string {
  return `/room/${encodeURIComponent(roomId)}/live2d-window`
}

/**
 * 是否跑在桌面壳的 WebView2 里。
 *
 * WebView2 对 window.open 的支持取决于壳有没有接管 NewWindowRequested——没接管时
 * 调用会「返回一个 Window 对象但界面毫无反应」。所以在壳里开不出桌面窗口时宁可
 * 退回应用内悬浮窗，也别赌浏览器弹窗。
 */
export function isWebView2Host(): boolean {
  if (typeof window === 'undefined') return false
  const chrome = (window as unknown as { chrome?: { webview?: unknown } })
    .chrome
  return Boolean(chrome && chrome.webview)
}

/** 弹窗尺寸：够放评论区与发送框，又不至于盖住主窗口的播放区 */
const COMMENTS_POPUP_WIDTH = 460
const COMMENTS_POPUP_HEIGHT = 720
/** 角色窗口偏竖：角色是按视口高度等比缩放的，窄一点更像「桌面挂件」 */
const LIVE2D_POPUP_WIDTH = 420
const LIVE2D_POPUP_HEIGHT = 560
/**
 * 命名窗口：同一个名字重复打开会复用（导航到新地址）而不是再开一个，
 * 避免用户点几次就堆出一排小窗；切房间时窗口跟着换房间。
 */
const COMMENTS_POPUP_NAME = 'zviewer-comments-window'
const LIVE2D_POPUP_NAME = 'zviewer-live2d-window'

/**
 * 在电脑浏览器里开一个独立窗口。
 *
 * 必须在用户点击的同步流程里调用——先 await 别的请求再 window.open 会被
 * 弹窗拦截器当成非用户行为。返回 null 表示被拦下。
 */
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

/**
 * 在电脑浏览器里开一个独立的评论小窗。
 *
 * 返回 null 表示被弹窗拦截器拦下，调用方回退应用内悬浮窗。
 */
export function openCommentsBrowserWindow(roomId: string): Window | null {
  if (!roomId) return null
  return openPopupWindow(
    commentsWindowHref(roomId),
    COMMENTS_POPUP_NAME,
    COMMENTS_POPUP_WIDTH,
    COMMENTS_POPUP_HEIGHT
  )
}

/** 在电脑浏览器里开一个独立的角色窗口（与评论小窗同一套：命名窗口复用）。 */
export function openLive2DBrowserWindow(roomId: string): Window | null {
  if (!roomId) return null
  return openPopupWindow(
    live2DWindowHref(roomId),
    LIVE2D_POPUP_NAME,
    LIVE2D_POPUP_WIDTH,
    LIVE2D_POPUP_HEIGHT
  )
}

/**
 * 评论窗口页面首帧之前执行：把 URL 里的票据写进本地存储并清理地址栏。
 *
 * 只在 desktopWindow=1 时生效；普通页面（含浏览器 window.open 打开的同款
 * 页面）完全不受影响。
 */
export function bootstrapDesktopWindowAuth(): boolean {
  if (typeof window === 'undefined') return false
  const params = new URLSearchParams(window.location.search)
  if (params.get('desktopWindow') !== '1') return false
  const token = params.get('desktopToken') ?? ''
  const refresh = params.get('desktopRefresh') ?? ''
  if (!token) return false
  saveAuthTokens(token, refresh || undefined)

  // 票据已经落到本地存储，URL 里没必要再留着（避免被复制外传）。
  params.delete('desktopToken')
  params.delete('desktopRefresh')
  const query = params.toString()
  const next = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
  try {
    window.history.replaceState(null, '', next)
  } catch {
    // history 不可用时忽略：票据仍在内存里，请求照常可用
  }
  return true
}
