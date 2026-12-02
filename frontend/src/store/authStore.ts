import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type UserRole = 'root' | 'admin' | 'user' | 'guest'

export interface User {
  id: string
  username: string
  role: UserRole
  status?: 'active' | 'pending'
  /** 头像 URL，相对路径；null 表示使用默认头像 */
  avatar?: string | null
}

export type AutoLoginStatus = 'idle' | 'pending' | 'done'

interface AuthState {
  /**
   * 已废弃：token 由 httpOnly cookie 管理，前端读不到；恒为空字符串，仅为兼容旧引用
   */
  accessToken: string
  refreshToken: string
  user: User | null
  isAuthenticated: boolean
  autoLoginStatus: AutoLoginStatus
  /**
   * 本次页面加载的鉴权引导是否已有终态，不持久化
   *
   * 持久化的 autoLoginStatus='done' 只代表上一页面生命周期，RequireAuth 若信任它，
   * 会把未认证首访直接重定向到 /login
   */
  authResolved: boolean
  /** 用户主动登出，AuthInitializer 据此跳过 guest 自动登录 */
  hasLoggedOut: boolean
  setUser: (user: User | null) => void
  /**
   * 登录成功后写入 user，token 由后端下发 cookie，无需参数
   */
  login: (user: User) => void
  /** 主动登出，清空 user；cookie 由调用方请求 /api/auth/logout 清除 */
  logout: () => void
  setAutoLoginStatus: (status: AutoLoginStatus) => void
  /** 鉴权引导完成，RequireAuth 据此放行重定向 */
  markAuthResolved: () => void
  /** 会话过期（refresh 失败），清空 user */
  expireSession: () => void
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set) => ({
      accessToken: '',
      refreshToken: '',
      user: null,
      isAuthenticated: false,
      autoLoginStatus: 'idle',
      authResolved: false,
      hasLoggedOut: false,
      setUser: (user) => set({ user, isAuthenticated: !!user }),
      login: (user) =>
        set({
          user,
          isAuthenticated: true,
          autoLoginStatus: 'done',
          hasLoggedOut: false,
        }),
      logout: () =>
        set({
          user: null,
          isAuthenticated: false,
          autoLoginStatus: 'done',
          hasLoggedOut: true,
        }),
      setAutoLoginStatus: (status) => set({ autoLoginStatus: status }),
      markAuthResolved: () => set({ authResolved: true }),
      expireSession: () =>
        set({
          user: null,
          isAuthenticated: false,
          // 不能置 'done'：AuthInitializer 随后会异步降级为 guest，
          // 此期间 RequireAuth 靠 'idle' 等待，提前置 done 会把首访直接踢到 /login
          autoLoginStatus: 'idle',
          hasLoggedOut: false,
        }),
    }),
    {
      name: 'zcontrol-auth-storage',
      partialize: (state) => ({
        // autoLoginStatus 必须持久化：useSocket 靠它决定是否建 socket，
        // 重置为 'idle' 会导致刷新后 socket 不创建，应用不可用
        user: state.user,
        isAuthenticated: state.isAuthenticated,
        hasLoggedOut: state.hasLoggedOut,
        autoLoginStatus: state.autoLoginStatus,
      }),
    }
  )
)
