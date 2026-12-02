/**
 * 一起看全屏评论区侧边栏：鼠标移到 stage 右缘滑出，仅响应鼠标。
 * 渲染为 .zart-stage 子节点，原生全屏与网页全屏下均可见。
 * 仅在全屏期间挂载，退出即卸载并释放 socket 监听
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Socket } from 'socket.io-client'
import { CommentPanel } from '@/components/CommentPanel'
import { cn } from '@/lib/utils'

/** 右缘触发区宽度(px):指针进入 stage 右缘该区域即展开侧边栏 */
const EDGE_WIDTH_PX = 24
/** 指针离开触发区/侧边栏后的收起延迟:覆盖「触发区 → 面板」之间的空隙移动 */
const DOCK_CLOSE_DELAY_MS = 320

interface FullscreenCommentDockProps {
  socket: Socket | null
  roomId: string
  stageRef: React.RefObject<HTMLDivElement | null>
  /** 热键钉住：双击控制键强制展开或收起，不受鼠标移出影响 */
  pinned?: boolean
  /** 鼠标移到右缘自动唤出（默认开启）；关闭后只能通过双击唤出 */
  edgeHover?: boolean
}

export function FullscreenCommentDock({
  socket,
  roomId,
  stageRef,
  pinned = false,
  edgeHover = true,
}: FullscreenCommentDockProps) {
  const [open, setOpen] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    clearCloseTimer()
    closeTimerRef.current = setTimeout(
      () => setOpen(false),
      DOCK_CLOSE_DELAY_MS
    )
  }, [clearCloseTimer])

  // 监听 stage 上的指针移动；原生全屏时 stage 即全屏元素，网页全屏时铺满视口
  useEffect(() => {
    const stage = stageRef.current
    if (!stage || !edgeHover) return

    const handlePointerMove = (e: PointerEvent) => {
      // 触屏不触发，避免拖进度条误滑出侧栏
      if (e.pointerType !== 'mouse') return
      // 指针在侧栏内保持展开
      if (
        e.target instanceof Element &&
        e.target.closest('[data-fullscreen-comment-dock]')
      ) {
        clearCloseTimer()
        return
      }
      const rect = stage.getBoundingClientRect()
      if (e.clientX >= rect.right - EDGE_WIDTH_PX) {
        clearCloseTimer()
        setOpen(true)
      } else {
        scheduleClose()
      }
    }

    const handlePointerLeave = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      scheduleClose()
    }

    stage.addEventListener('pointermove', handlePointerMove)
    stage.addEventListener('pointerleave', handlePointerLeave)
    return () => {
      stage.removeEventListener('pointermove', handlePointerMove)
      stage.removeEventListener('pointerleave', handlePointerLeave)
      clearCloseTimer()
    }
  }, [stageRef, edgeHover, clearCloseTimer, scheduleClose])

  return (
    <aside
      data-fullscreen-comment-dock
      aria-hidden={!(open || pinned)}
      onMouseEnter={clearCloseTimer}
      onMouseLeave={scheduleClose}
      className={cn(
        'lt-blur-surface absolute right-2 top-1/2 z-[85] flex w-[344px] max-w-[calc(100%-1rem)] -translate-y-1/2 flex-col overflow-hidden',
        'rounded-[var(--md-sys-shape-corner)] transition-all duration-300',
        open || pinned
          ? 'pointer-events-auto translate-x-0 opacity-100'
          : 'pointer-events-none translate-x-6 opacity-0'
      )}
      style={{
        height: 'min(640px, calc(100% - 96px))',
        backgroundColor:
          'color-mix(in srgb, var(--md-sys-color-surface-container) 55%, transparent)',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        border:
          '1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 60%, transparent)',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.35)',
      }}
    >
      {/* 评论区用 side-dock-body 作用域去白底；保留弹幕开关 */}
      <div className="side-dock-body flex min-h-0 flex-1 flex-col p-2">
        <CommentPanel socket={socket} roomId={roomId} commentsOnly />
      </div>
    </aside>
  )
}
