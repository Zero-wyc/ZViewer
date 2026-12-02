/** 溢出跑马灯：文本超宽 8px 才滚动，双帧测量 + ResizeObserver 重判，42px/s 无缝循环 */
import { useEffect, useRef, useState } from 'react'

/** 溢出阈值（px）：超出该值才启动滚动 */
const OVERFLOW_THRESHOLD_PX = 8
/** 滚动速度（px/s） */
const SPEED_PX_PER_SEC = 42
/** 循环体间隙（px） */
const LOOP_GAP_PX = 36
/** 启动延迟（ms） */
const START_DELAY_MS = 900

export function OverflowMarquee({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const [overflowing, setOverflowing] = useState(false)
  /** 动画代次：变化时重启 WAAPI 动画 */
  const [runId, setRunId] = useState(0)

  // 双帧测量第一份文本宽度，避免 scrollWidth 估算在字体未就绪时误判；容器变化重测
  useEffect(() => {
    let raf1 = 0
    let raf2 = 0
    const measure = () => {
      const wrap = wrapRef.current
      const firstSpan = innerRef.current?.children[0] as HTMLElement | undefined
      if (!wrap || !firstSpan) return
      const isOverflow =
        firstSpan.offsetWidth - wrap.clientWidth > OVERFLOW_THRESHOLD_PX
      setOverflowing(isOverflow)
      setRunId((n) => n + 1)
    }
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(measure)
    })
    const wrap = wrapRef.current
    const ro = new ResizeObserver(measure)
    if (wrap) ro.observe(wrap)
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      ro.disconnect()
    }
  }, [text])

  // WAAPI 位移一个「文本宽 + gap」周期后循环
  useEffect(() => {
    if (!overflowing) return
    const firstSpan = innerRef.current?.children[0] as HTMLElement | undefined
    const inner = innerRef.current
    if (!inner || !firstSpan) return
    const distance = firstSpan.offsetWidth + LOOP_GAP_PX
    if (distance <= 0) return
    const anim = inner.animate(
      [
        { transform: 'translateX(0)' },
        { transform: `translateX(-${distance}px)` },
      ],
      {
        duration: (distance / SPEED_PX_PER_SEC) * 1000,
        delay: START_DELAY_MS,
        easing: 'linear',
        iterations: Infinity,
      }
    )
    return () => anim.cancel()
  }, [overflowing, runId])

  return (
    <div
      ref={wrapRef}
      className={`relative min-w-0 overflow-hidden ${className ?? ''}`}
    >
      <div
        ref={innerRef}
        className="flex w-max items-center whitespace-nowrap will-change-transform"
      >
        <span className="block">{text}</span>
        {/* 未溢出时第二份文本隐藏，避免短文本重复显示 */}
        <span
          className="block"
          style={{
            width: LOOP_GAP_PX,
            visibility: overflowing ? 'visible' : 'hidden',
          }}
          aria-hidden="true"
        />
        <span
          className="block"
          style={{ visibility: overflowing ? 'visible' : 'hidden' }}
          aria-hidden="true"
        >
          {text}
        </span>
      </div>
    </div>
  )
}
