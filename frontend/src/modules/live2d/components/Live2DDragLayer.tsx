import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Check, Move, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui'
import { t } from '@/i18n'
import { clampDragOffset } from '../core/drag'
import type { Live2DRenderer } from '../core/live2d-renderer'
import { getEntry, setLocalDrag } from '../core/scene'

// 拖拽模式的透明抓取层：canvas 是 pointer-events:none，用手势 div 接事件
// 所有可见角色都可拖，位置按人记为本机偏好，不上行
// 包围盒每帧变化，用 rAF 直写 style，不进 React state

export interface Live2DDragLayerProps {
  renderer: Live2DRenderer | null
  /** 可拖拽的角色（按可视次序）。空数组时只剩提示条 */
  sids: string[]
  /** 提示条的挂载容器（原生全屏时要进全屏子树） */
  container?: HTMLElement | null
  /** 偏移变化；final=true 表示松手（宿主据此落本机偏好） */
  onDrag: (sid: string, x: number, y: number, final: boolean) => void
  /** 所有角色回到默认站位 */
  onReset: () => void
  onExit: () => void
}

interface Gesture {
  sid: string
  pointerId: number
  startX: number
  startY: number
  baseX: number
  baseY: number
}

export function Live2DDragLayer({
  renderer,
  sids,
  container,
  onDrag,
  onReset,
  onExit,
}: Live2DDragLayerProps) {
  const boxesRef = useRef(new Map<string, HTMLDivElement>())
  const gestureRef = useRef<Gesture | null>(null)
  // 松手时用它补发终值：中间几帧可能正好落在节流窗口里被丢掉了
  const latestRef = useRef({ x: 0, y: 0 })

  useEffect(() => {
    let raf = 0
    // 只在数值真的变了时才写 style：静止的模型不产生任何 DOM 写入
    const last = new Map<string, string>()
    const tick = () => {
      for (const sid of sids) {
        const el = boxesRef.current.get(sid)
        if (!el) continue
        const box = renderer?.boundsOf(sid) ?? null
        const key = box
          ? `${box.x.toFixed(1)},${box.y.toFixed(1)},${box.width.toFixed(1)},${box.height.toFixed(1)}`
          : ''
        if (last.get(sid) === key) continue
        last.set(sid, key)
        el.style.visibility = box ? 'visible' : 'hidden'
        if (box) {
          el.style.transform = `translate3d(${box.x}px, ${box.y}px, 0)`
          el.style.width = `${box.width}px`
          el.style.height = `${box.height}px`
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [renderer, sids])

  // ESC 退出拖拽模式；提示条上的「完成」是另一条退路
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onExit()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onExit])

  /** 手势收尾：抬起、取消、丢捕获都要交出终值 */
  const finish = (pointerId: number) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== pointerId) return
    gestureRef.current = null
    onDrag(gesture.sid, latestRef.current.x, latestRef.current.y, true)
  }

  const onPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    sid: string
  ) => {
    // 右键留给菜单，中键留给浏览器的自动滚动
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const entry = getEntry(sid)
    const baseX = entry?.targetDragX ?? 0
    const baseY = entry?.targetDragY ?? 0
    latestRef.current = { x: baseX, y: baseY }
    gestureRef.current = {
      sid,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX,
      baseY,
    }
    // 捕获指针：手指出框、鼠标划出屏幕都不该中断拖拽
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    // 视口尺寸优先取渲染器的，窗口尺寸变化时会差一两帧
    const view = renderer?.viewport() ?? {
      width: window.innerWidth,
      height: window.innerHeight,
    }
    const rawX =
      gesture.baseX + (event.clientX - gesture.startX) / Math.max(1, view.width)
    const rawY =
      gesture.baseY +
      (event.clientY - gesture.startY) / Math.max(1, view.height)
    // 位置是本机偏好，不夹回画面；回位靠「回到默认」或右键菜单
    const next = renderer
      ? renderer.clampOffset(rawX, rawY)
      : clampDragOffset(rawX, rawY)
    latestRef.current = next
    // 本地立刻落地（跟手）；位置不上行，也不需要节流
    setLocalDrag(gesture.sid, next.x, next.y)
    onDrag(gesture.sid, next.x, next.y, false)
  }

  return (
    <>
      {sids.map((sid) => (
        <div
          key={sid}
          ref={(el) => {
            if (el) boxesRef.current.set(sid, el)
            else boxesRef.current.delete(sid)
          }}
          role="presentation"
          // 供冒烟脚本定位
          data-live2d-drag={sid}
          onPointerDown={(event) => onPointerDown(event, sid)}
          onPointerMove={onPointerMove}
          onPointerUp={(event) => finish(event.pointerId)}
          onPointerCancel={(event) => finish(event.pointerId)}
          onLostPointerCapture={(event) => finish(event.pointerId)}
          className="absolute left-0 top-0 cursor-grab touch-none active:cursor-grabbing"
          style={{
            pointerEvents: 'auto',
            visibility: 'hidden',
            border: '1px dashed var(--md-sys-color-primary)',
            borderRadius: 12,
            background:
              'color-mix(in srgb, var(--md-sys-color-primary) 7%, transparent)',
          }}
        />
      ))}
      {createPortal(
        <div
          // 提示条放顶部，避免盖住画面底部的角色
          className="glass-strong fixed top-[84px] left-1/2 z-[120] flex max-w-[calc(100vw-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-full px-3 py-1.5 max-md:top-[72px]"
          style={{
            pointerEvents: 'auto',
            color: 'var(--md-sys-color-on-surface)',
            boxShadow: '0 12px 32px -8px rgba(0, 0, 0, 0.45)',
          }}
        >
          <Move size={14} className="opacity-60" />
          <span className="whitespace-nowrap text-[11px]">
            {t('拖动角色移动')}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disableAnimation
            icon={<RotateCcw className="h-3.5 w-3.5" />}
            onClick={onReset}
            title={t('所有角色回到默认站位')}
          >
            {t('回到默认')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disableAnimation
            icon={<Check className="h-3.5 w-3.5" />}
            onClick={onExit}
          >
            {t('完成')}
          </Button>
        </div>,
        container ?? document.body
      )}
    </>
  )
}
