/** 用户角色共享常量 */
import { t } from '@/i18n'

export type UserRole = 'root' | 'admin' | 'user' | 'guest'

export const USER_ROLE_LABELS: Record<UserRole, string> = {
  root: '超级管理员',
  admin: '管理员',
  user: '普通用户',
  guest: '游客',
}

/** 渲染期取词，切语言后跟着变 */
export function userRoleLabel(role: UserRole): string {
  return t(USER_ROLE_LABELS[role])
}

/** 角色对应的 ui/Tag color */
export type RoleTagColor =
  'default' | 'primary' | 'success' | 'warning' | 'danger' | 'cyan' | 'purple'

export const USER_ROLE_TAG_COLORS: Record<UserRole, RoleTagColor> = {
  root: 'primary',
  admin: 'cyan',
  user: 'default',
  guest: 'default',
}

/** 角色对应的主题 CSS 变量色 */
export const USER_ROLE_CSS_COLORS: Record<UserRole, string> = {
  root: 'var(--md-sys-color-error)',
  admin: 'var(--md-sys-color-primary)',
  user: 'var(--md-sys-color-tertiary)',
  guest: 'var(--md-sys-color-outline)',
}
