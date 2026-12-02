/**
 * 房间内导航守卫：拦截离开并弹出确认框，调用方需渲染返回的 confirmModal
 */
import { useState, useCallback } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useRoomStore } from '@/store/roomStore'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { LogOut } from 'lucide-react'
import { t } from '@/i18n'

export function useRoomExitGuard() {
  const navigate = useNavigate()
  const location = useLocation()
  const activeRoomId = useRoomStore((state) => state.activeRoomId)

  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pendingPath, setPendingPath] = useState<string | null>(null)

  /** 当前是否在房间路由内 */
  const isInRoomRoute =
    location.pathname === '/room' || location.pathname.startsWith('/room/')

  /** 是否需要守卫：有活跃房间且当前在房间路由 */
  const needsGuard = !!activeRoomId && isInRoomRoute

  /**
   * 守卫导航：如果当前在房间内，弹出确认对话框；否则直接导航。
   *
   * @param targetPath 目标路由路径
   */
  const guardNavigate = useCallback(
    (targetPath: string) => {
      if (!needsGuard) {
        navigate(targetPath)
        return
      }
      setPendingPath(targetPath)
      setConfirmOpen(true)
    },
    [needsGuard, navigate]
  )

  /**
   * 确认离开：只做导航，不销毁房间状态
   *
   * 房主 socket 与观众加入状态都保留，activeRoomId 保留以便「回到房间」；
   * 进入或创建另一个房间时才真正释放当前房间
   */
  const confirmExit = useCallback(() => {
    setConfirmOpen(false)
    const target = pendingPath ?? '/'
    setPendingPath(null)
    navigate(target)
  }, [pendingPath, navigate])

  const cancelExit = useCallback(() => {
    setConfirmOpen(false)
    setPendingPath(null)
  }, [])

  /** 确认对话框 JSX（调用方需渲染） */
  const confirmModal = (
    <Modal
      open={confirmOpen}
      onClose={cancelExit}
      title={t('离开房间')}
      footer={
        <>
          <Button variant="secondary" onClick={cancelExit}>
            {t('取消')}
          </Button>
          <Button variant="primary" onClick={confirmExit}>
            {t('确认离开')}
          </Button>
        </>
      }
    >
      <div className="flex items-start gap-3 py-2">
        <div
          className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full"
          style={{
            backgroundColor: 'var(--md-sys-color-primary-container)',
          }}
        >
          <LogOut
            className="h-5 w-5"
            style={{ color: 'var(--md-sys-color-on-primary-container)' }}
          />
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium text-[var(--md-sys-color-on-surface)]">
            {t('确定要离开当前房间吗？')}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
            {t(
              '房间会继续保持运行，你随时可以通过右上角的「回到房间」按钮返回。进入或创建新房间时，当前房间才会真正退出。'
            )}
          </p>
        </div>
      </div>
    </Modal>
  )

  return {
    /** 守卫导航：在房间内时弹出确认，否则直接导航 */
    guardNavigate,
    /** 确认对话框 JSX，需在组件树中渲染 */
    confirmModal,
    /** 是否需要守卫（当前在房间内） */
    needsGuard,
  }
}
