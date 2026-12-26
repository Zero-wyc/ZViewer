import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { DoorOpen, X } from 'lucide-react'
import { useRoomStore } from '@/store/roomStore'
import { useSocket } from '@/hooks/useSocket'
import { cn } from '@/lib/utils'
import { t } from '@/i18n'

/**
 * 回到房间浮动入口：有活跃房间且不在房间路由时显示，点击返回 /room/:activeRoomId
 * 关闭按钮才真正退出：房主 emit host-leave 进入宽限期，再 exitRoom() 清本地状态
 */
export function ReturnToRoomButton() {
  const location = useLocation()
  const navigate = useNavigate()
  const { socket } = useSocket()
  const activeRoomId = useRoomStore((state) => state.activeRoomId)
  const roomName = useRoomStore((state) => state.roomName)
  const exitRoom = useRoomStore((state) => state.exitRoom)

  // 不能用 startsWith('/room')，否则 /rooms 会被误判
  const isInRoomRoute =
    location.pathname === '/room' || location.pathname.startsWith('/room/')

  const shouldShow = !!activeRoomId && !isInRoomRoute

  // 配合退场动画，shouldShow=false 时延迟卸载
  const [render, setRender] = useState(false)
  const [exiting, setExiting] = useState(false)

  // React Compiler 严格规则误报：render/exiting 仅用于入场/退场动画状态同步。
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (shouldShow) {
      setRender(true)
      setExiting(false)
    } else if (render) {
      setExiting(true)
      const timer = setTimeout(() => {
        setRender(false)
        setExiting(false)
      }, 280)
      return () => clearTimeout(timer)
    }
  }, [shouldShow, render])
  /* eslint-enable react-hooks/set-state-in-effect */

  if (!render || !activeRoomId) return null

  const handleReturn = () => {
    navigate(`/room/${activeRoomId}`)
  }

  const handleExit = (e: React.MouseEvent) => {
    e.stopPropagation()
    // 房主 emit host-leave 进入 10 分钟宽限期，期间可通过房间链接恢复房主身份；
    // 观众 emit leave-room 结束会话并退出广播组，避免人走了还占着人数位
    try {
      if (activeRoomId) {
        if (sessionStorage.getItem('zcontrol-host-room') === activeRoomId) {
          socket?.emit('host-leave', () => {
            /* ack */
          })
        } else {
          socket?.emit('leave-room', { roomId: activeRoomId }, () => {
            /* ack */
          })
        }
      }
    } catch {
      // ignore
    }
    exitRoom()
  }

  return (
    <div
      className={cn(
        'fixed top-20 right-4 z-40',
        exiting ? 'zen-toast-exit' : 'zen-toast-enter'
      )}
    >
      <button
        onClick={handleReturn}
        className={cn(
          'group flex items-center gap-2.5 rounded-[var(--md-sys-shape-corner)] border border-[var(--glass-border)] px-4 py-2.5 shadow-lg transition-all duration-200',
          'hover:scale-[1.02] hover:shadow-xl active:scale-[0.98]'
        )}
        style={{
          backgroundColor: 'var(--glass-bg)',
          backdropFilter: 'blur(var(--glass-blur-strong))',
          WebkitBackdropFilter: 'blur(var(--glass-blur-strong))',
          boxShadow:
            '0 8px 24px -8px color-mix(in srgb, var(--md-sys-color-primary) 25%, transparent)',
        }}
        title={t('回到房间')}
      >
        {/* 图标容器 */}
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--md-sys-shape-corner)]"
          style={{
            backgroundColor: 'var(--md-sys-color-primary-container)',
            color: 'var(--md-sys-color-on-primary-container)',
          }}
        >
          <DoorOpen className="h-4 w-4" />
        </span>

        <div className="flex flex-col items-start">
          <span className="text-sm font-medium text-[var(--md-sys-color-on-surface)]">
            {t('回到房间')}
          </span>
          {roomName ? (
            <span className="text-[10px] uppercase tracking-wide text-[var(--md-sys-color-on-surface-variant)]">
              {roomName}
            </span>
          ) : (
            <span className="text-[10px] uppercase tracking-wide text-[var(--md-sys-color-on-surface-variant)]">
              {activeRoomId}
            </span>
          )}
        </div>

        {/* 点击退出房间 */}
        <span
          onClick={handleExit}
          role="button"
          tabIndex={0}
          className="ml-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full opacity-50 transition-all hover:scale-110 hover:opacity-100"
          title={t('退出房间')}
          style={{
            backgroundColor:
              'color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent)',
          }}
        >
          <X className="h-3 w-3 text-[var(--md-sys-color-on-surface)]" />
        </span>
      </button>
    </div>
  )
}
