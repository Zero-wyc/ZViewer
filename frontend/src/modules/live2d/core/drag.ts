// 偏移是相对槽位基准位置的比例：0.1 表示向右挪视口宽度的 10%；用比例而非像素，
// 窗口大小变化后观感一致。纯本机展示，不同步；只夹取上限，不把模型夹回可见区

/** 偏移上限，视口宽/高的 1.5 倍；挡住拖拽事件里的越界值 */
export const LIVE2D_DRAG_LIMIT = 1.5

export interface DragOffset {
  /** 正数向右（视口宽度的比例） */
  x: number
  /** 正数向下（视口高度的比例） */
  y: number
}

export function clampDragOffset(x: number, y: number): DragOffset {
  return {
    x: clampAxis(x, -LIVE2D_DRAG_LIMIT, LIVE2D_DRAG_LIMIT),
    y: clampAxis(y, -LIVE2D_DRAG_LIMIT, LIVE2D_DRAG_LIMIT),
  }
}

function clampAxis(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return 0
  if (lo > hi) return (lo + hi) / 2
  if (v < lo) return lo
  if (v > hi) return hi
  return v
}
