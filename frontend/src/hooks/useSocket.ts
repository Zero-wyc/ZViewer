import { useEffect, useMemo, useRef, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import { useAuthStore, type User } from '@/store/authStore'
import { ensureGuestSession, getSocketUrl, refreshAccessToken } from '@/lib/api'
import { buildSocketAuth } from '@/lib/authTransport'

let globalSocket: Socket | null = null
/** 语音媒体专用连接（语音帧与业务消息隔离，消除 TCP 队头阻塞） */
let globalMediaSocket: Socket | null = null
let refCount = 0
let disconnectTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 创建 Socket.IO 连接：withCredentials 携带 httpOnly cookie 供后端中间件认证，
 * auth.token 用于 cookie 不可用的跨站与直连场景；autoConnect 由调用方控制
 */
function getSocket(): Socket {
  if (globalSocket) return globalSocket

  const socketUrl = getSocketUrl()
  const socket = io(socketUrl, {
    transports: ['websocket', 'polling'],
    autoConnect: false,
    withCredentials: true,
    // HTTPS 走 cookie，HTTP 走 auth.token，每次握手取最新值
    // socket.io v4 的 auth 是回调风格：cb(payload)
    auth: (cb: (data: Record<string, string>) => void) => {
      cb(buildSocketAuth())
    },
  })
  globalSocket = socket

  // 只有自然过期的 JWT 能恢复 server disconnect，被踢则保持断开
  // 装在共享 socket 上，各 useSocket 订阅者共用这次恢复
  let authExpired = false
  let recoveringServerDisconnect = false
  let recoveryGeneration = 0
  socket.on('auth-expired', (payload: { code?: string } | undefined) => {
    authExpired = payload?.code === 'TOKEN_EXPIRED'
  })
  const clearExpiryNotice = () => {
    authExpired = false
    recoveryGeneration++
  }
  socket.on('connect', clearExpiryNotice)
  socket.on('viewer-kicked', clearExpiryNotice)
  socket.on('room-closed', clearExpiryNotice)
  socket.on('disconnect', (reason: string) => {
    const expired = authExpired
    clearExpiryNotice()
    if (
      reason !== 'io server disconnect' ||
      !expired ||
      recoveringServerDisconnect
    ) {
      return
    }
    const auth = useAuthStore.getState()
    const user = auth.user
    if (!user || auth.hasLoggedOut || refCount <= 0) return

    const generation = recoveryGeneration
    const canRecover = () => {
      const currentAuth = useAuthStore.getState()
      return (
        globalSocket === socket &&
        refCount > 0 &&
        currentAuth.user === user &&
        !currentAuth.hasLoggedOut &&
        generation === recoveryGeneration &&
        !socket.connected
      )
    }
    recoveringServerDisconnect = true
    const recover = async () => {
      for (let attempt = 0; attempt < 3 && canRecover(); attempt++) {
        const refreshed = await refreshAccessToken()
        if (!canRecover()) return
        if (refreshed) {
          socket.connect()
          return
        }
        if (attempt < 2) {
          await new Promise((resolve) =>
            setTimeout(resolve, attempt === 0 ? 1000 : 3000)
          )
        }
      }
    }
    void recover().finally(() => {
      recoveringServerDisconnect = false
    })
  })

  // 调试钩子：暴露 socket 到 window 以便检查内部状态
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __debugSocket?: Socket }).__debugSocket =
      globalSocket
  }

  return globalSocket
}

/**
 * 语音媒体专用连接：同地址同认证，只走 WebSocket，只承载语音帧
 * 与主连接隔离，避免字幕、弹幕等大消息的队头阻塞波及音频帧
 */
export function getVoiceMediaSocket(): Socket {
  if (globalMediaSocket) return globalMediaSocket

  globalMediaSocket = io(getSocketUrl(), {
    transports: ['websocket'],
    autoConnect: false,
    withCredentials: true,
    auth: (cb: (data: Record<string, string>) => void) => {
      cb(buildSocketAuth())
    },
  })

  return globalMediaSocket
}

/** 销毁语音媒体专用连接（后端地址变化等场景） */
export function resetVoiceMediaSocket(): void {
  if (globalMediaSocket) {
    try {
      globalMediaSocket.disconnect()
    } catch {
    }
    globalMediaSocket = null
  }
}

/**
 * 断开重连：刷新 token 后重新走握手，auth 回调会取最新凭据
 * disconnect + connect 复用同一 Socket 实例
 */
export function reconnectSocket() {
  if (!globalSocket) return
  globalSocket.disconnect()
  // 延迟避免 disconnect/connect 落在同一事件循环
  setTimeout(() => {
    if (globalSocket && !globalSocket.connected) {
      globalSocket.connect()
    }
  }, 50)
}

/**
 * 销毁全局 socket 实例：后端地址变化后旧实例仍指向原地址，必须重建
 */
export function resetSocket(): void {
  if (globalSocket) {
    try {
      globalSocket.disconnect()
    } catch {
    }
    globalSocket = null
  }
  resetVoiceMediaSocket()
  refCount = 0
  if (disconnectTimer) {
    clearTimeout(disconnectTimer)
    disconnectTimer = null
  }
}

export function useSocket() {
  // 防止 connect_error 触发多次并发 refresh
  const isRefreshingRef = useRef(false)

  // 游客也有 accessToken cookie，同样要建连接
  // 只等 AuthInitializer 完成 autoLogin，避免过早创建 socket
  const autoLoginStatus = useAuthStore((s) => s.autoLoginStatus)
  const shouldCreateSocket = autoLoginStatus === 'done'

  const socket = useMemo(() => {
    if (!shouldCreateSocket) return null
    return getSocket()
  }, [shouldCreateSocket])

  const [connected, setConnected] = useState(() => socket?.connected ?? false)

  useEffect(() => {
    if (!socket) return

    refCount++
    if (disconnectTimer) {
      clearTimeout(disconnectTimer)
      disconnectTimer = null
    }
    if (!socket.connected) {
      socket.connect()
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 初始化连接状态
    setConnected(socket.connected)

    const onConnect = () => {
      setConnected(true)
    }
    const onDisconnect = (reason: string) => {
      console.warn('[useSocket] disconnected:', reason)
      setConnected(false)
    }
    const onConnectError = async (err: Error) => {
      console.warn('[useSocket] connect_error:', err.message)
      // 认证类错误（access token 过期）：refresh → guest token → 保持断开
      const msg = err.message || ''
      const isAuthError =
        msg.includes('未提供认证令牌') ||
        msg.includes('认证令牌无效') ||
        msg.includes('认证令牌已过期') ||
        msg.includes('token') ||
        msg.includes('unauthorized') ||
        msg.includes('not authenticated')

      if (!isAuthError || isRefreshingRef.current) {
        setConnected(false)
        return
      }

      isRefreshingRef.current = true
      try {
        // 刷新 token 后重连
        if (await refreshAccessToken()) {
          reconnectSocket()
          return
        }

        // refresh 失败则取游客身份。ensureGuestSession 自带并发去重与失败冷却：
        // connect_error 会在多个连接实例上同时触发，直接打 guest 接口会形成请求风暴
        const guest = await ensureGuestSession()
        if (guest) {
          useAuthStore.getState().setUser({
            id: guest.user.id,
            username: guest.user.username,
            role: guest.user.role as User['role'],
            status: guest.user.status,
            avatar: guest.user.avatar,
          })
          // 不主动 disconnect/connect：socket.io 正按退避间隔重连，
          // 每次重连都会重新取 auth，强行立刻重连会打穿退避
          return
        }

        // 拿不到游客身份（冷却中或后端拒绝）则保持断开，交给 socket.io 退避；
        // 不登出，登出会清掉可用凭据
        setConnected(false)
        return
      } catch {
        // 网络错误不登出，等 socket.io 自动重试
      } finally {
        isRefreshingRef.current = false
      }
      setConnected(false)
    }

    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('connect_error', onConnectError)

    return () => {
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('connect_error', onConnectError)

      refCount--
      if (refCount <= 0) {
        if (disconnectTimer) clearTimeout(disconnectTimer)
        disconnectTimer = setTimeout(() => {
          if (refCount <= 0 && globalSocket === socket) {
            socket.disconnect()
          }
        }, 100)
      }
    }
  }, [socket])

  // socket 不存在时强制返回未连接，避免在 effect 中同步 setState
  return { socket, connected: socket ? connected : false }
}
