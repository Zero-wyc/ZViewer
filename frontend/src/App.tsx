import { Suspense, lazy, useEffect, useRef } from 'react'
import { Routes, Route, Navigate, useParams } from 'react-router-dom'
import { Layout } from '@/components/Layout'
import { ThemeProvider } from '@/components/ThemeProvider'
import { RequireAuth } from '@/components/RequireAuth'
import { useAuthStore, type User } from '@/store/authStore'
import { useSystemSettingsStore } from '@/store/systemSettingsStore'
import { useLanguageStore } from '@/store/languageStore'
import { i18next } from '@/i18n'
import { apiFetch, ensureGuestSession, resetSessionExpired } from '@/lib/api'
import { reconnectSocket } from '@/hooks/useSocket'
import { useBackendHealth } from '@/hooks/useBackendHealth'
import { ReturnToRoomButton } from '@/components/ReturnToRoomButton'
import HomePage from '@/pages/HomePage'
import LoginPage from '@/pages/LoginPage'
import RoomPage from '@/modules/room/RoomPage'
import CommentsWindowPage from '@/modules/room/CommentsWindowPage'
import AdminPage from '@/pages/AdminPage'
import ProfilePage from '@/pages/ProfilePage'
import RoomsListPage from '@/pages/RoomsListPage'
import JoinByRoomIdPage from '@/pages/JoinByRoomIdPage'

/** Live2D 窗口页含 pixi 与 Cubism 引擎，按需加载以免拖重主包 */
const Live2DWindowPage = lazy(() => import('@/pages/Live2DWindowPage'))

function AuthInitializer() {
  const setUser = useAuthStore((s) => s.setUser)
  const setAutoLoginStatus = useAuthStore((s) => s.setAutoLoginStatus)
  const markAuthResolved = useAuthStore((s) => s.markAuthResolved)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const MAX_RETRIES = 8
    let attempts = 0
    // 记录挂载时用户 ID，用于识别验证期间的手动登录
    const userIdAtMount = useAuthStore.getState().user?.id

    const clearRetryTimer = () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }

    /** 获取 guest 身份；网络错误、5xx、429 时最多重试 3 次，手动登录后不覆盖 */
    const fetchGuestToken = async () => {
      // 已手动登录时不用 guest 覆盖
      const { isAuthenticated } = useAuthStore.getState()
      if (isAuthenticated) {
        setAutoLoginStatus('done')
        markAuthResolved()
        return
      }

      const MAX_GUEST_ATTEMPTS = 3
      for (let attempt = 1; attempt <= MAX_GUEST_ATTEMPTS; attempt++) {
        // force 跳过冷却，首屏必须尝试一次
        const guest = await ensureGuestSession(true)

        // 请求期间可能已手动登录
        const { isAuthenticated: nowAuthed } = useAuthStore.getState()
        if (nowAuthed) {
          setAutoLoginStatus('done')
          markAuthResolved()
          return
        }

        if (guest) {
          resetSessionExpired()
          setUser({
            id: guest.user.id,
            username: guest.user.username,
            role: guest.user.role as User['role'],
            status: guest.user.status,
            avatar: guest.user.avatar,
          })
          // 新凭据需要 socket 重连重新握手
          reconnectSocket()
          break
        }

        if (attempt >= MAX_GUEST_ATTEMPTS) break
        await new Promise((r) => setTimeout(r, 1500 * attempt))
      }

      // 终态标记 done，避免 UI 卡在校验中
      setAutoLoginStatus('done')
      markAuthResolved()
    }

    /** 验证 /api/auth/me；apiFetch 会自动 refresh 并重试 401，res.ok 即为会话有效 */
    const validate = async () => {
      clearRetryTimer()
      attempts += 1

      try {
        const res = await apiFetch('/api/auth/me')
        const data = (await res.json()) as {
          success: boolean
          user?: {
            id: string
            username: string
            role: string
            status?: 'active' | 'pending'
            avatar?: string | null
          }
        }
        if (res.ok && data.success && data.user) {
          setUser({
            id: data.user.id,
            username: data.user.username,
            role: data.user.role as User['role'],
            status: data.user.status,
            avatar: data.user.avatar,
          })
          setAutoLoginStatus('done')
          markAuthResolved()
          return
        }

        // 验证失败时先确认没有手动登录
        const userIdNow = useAuthStore.getState().user?.id
        if (userIdNow !== userIdAtMount) {

          setAutoLoginStatus('done')
          markAuthResolved()
          return
        }
        // 会话已过期，清除状态后降级为 guest
        useAuthStore.getState().expireSession()
        void fetchGuestToken()
        return
      } catch (err) {
        console.warn('[AuthInitializer] validate network error:', err)
        // 网络错误重试，耗尽后降级为 guest
        if (attempts < MAX_RETRIES) {
          retryTimerRef.current = setTimeout(validate, 2000)
        } else {
          const userIdNow = useAuthStore.getState().user?.id
          if (userIdNow !== userIdAtMount) {
            setAutoLoginStatus('done')
            markAuthResolved()
            return
          }
          useAuthStore.getState().expireSession()
          void fetchGuestToken()
        }
        return
      }
    }

    // 启动始终尝试 /auth/me；apiFetch 处理 refresh，失败则降级为 guest
    void validate()

    return () => {
      clearRetryTimer()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return null
}

function ShareRedirect() {
  // 旧链接 /share/:roomId 重定向到 /room/:roomId
  const { roomId } = useParams<{ roomId?: string }>()
  return <Navigate to={`/room/${roomId ?? ''}`} replace />
}

function WatchRedirect() {
  // 旧链接 /watch/:roomId 重定向到 /room/:roomId
  const { roomId } = useParams<{ roomId?: string }>()
  return <Navigate to={`/room/${roomId ?? ''}`} replace />
}

function App() {
  // 对比 /health.startedAt 检测后端重启并提示
  useBackendHealth()

  // t() 不订阅 store，由 App 重渲染带动整棵树；同时同步 <html lang>
  const language = useLanguageStore((s) => s.language)
  useEffect(() => {
    if (i18next.language !== language) void i18next.changeLanguage(language)
    document.documentElement.lang = language
  }, [language])

  // 公开设置无需鉴权，用于 HomePage 决定是否显示「开始共享」
  const fetchSettings = useSystemSettingsStore((s) => s.fetchSettings)
  useEffect(() => {
    void fetchSettings()
  }, [fetchSettings])

  return (
    <Layout>
      <ThemeProvider>
        <AuthInitializer />
        <ReturnToRoomButton />
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/room/:roomId?"
            element={
              <RequireAuth>
                <RoomPage />
              </RequireAuth>
            }
          />
          <Route
            path="/room/:roomId/comments-window"
            element={
              <RequireAuth>
                <CommentsWindowPage />
              </RequireAuth>
            }
          />
          <Route
            path="/room/:roomId/live2d-window"
            element={
              <RequireAuth>
                <Suspense fallback={null}>
                  <Live2DWindowPage />
                </Suspense>
              </RequireAuth>
            }
          />
          <Route path="/share/:roomId?" element={<ShareRedirect />} />
          <Route path="/watch/:roomId?" element={<WatchRedirect />} />
          <Route path="/direct-share" element={<Navigate to="/" replace />} />
          <Route path="/direct-watch" element={<Navigate to="/" replace />} />
          <Route
            path="/admin"
            element={
              <RequireAuth adminOnly>
                <AdminPage />
              </RequireAuth>
            }
          />
          <Route
            path="/profile"
            element={
              <RequireAuth forbiddenRoles={['guest']}>
                <ProfilePage />
              </RequireAuth>
            }
          />
          <Route
            path="/rooms"
            element={
              <RequireAuth>
                <RoomsListPage />
              </RequireAuth>
            }
          />
          <Route
            path="/join"
            element={
              <RequireAuth>
                <JoinByRoomIdPage />
              </RequireAuth>
            }
          />
        </Routes>
      </ThemeProvider>
    </Layout>
  )
}

export default App
