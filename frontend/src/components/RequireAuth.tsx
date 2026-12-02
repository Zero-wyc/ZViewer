import { Navigate, useLocation } from 'react-router-dom'
import { useAuthStore, type UserRole } from '@/store/authStore'

interface RequireAuthProps {
  children: React.ReactNode
  adminOnly?: boolean
  forbiddenRoles?: UserRole[]
}

export function RequireAuth({
  children,
  adminOnly = false,
  forbiddenRoles,
}: RequireAuthProps) {
  const { isAuthenticated, user, authResolved } = useAuthStore()
  const location = useLocation()

  // 引导校验没有终态前渲染 null，绝不重定向
  // 不能用持久化的 autoLoginStatus：它可能是上次生命周期的残留状态，会把首访弹去 /login
  if (!isAuthenticated && !authResolved) {
    return null
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location }} replace />
  }

  if (adminOnly && user?.role !== 'root' && user?.role !== 'admin') {
    return <Navigate to="/" state={{ from: location }} replace />
  }

  if (forbiddenRoles && user?.role && forbiddenRoles.includes(user.role)) {
    return <Navigate to="/" state={{ from: location }} replace />
  }

  return <>{children}</>
}
