/**
 * 计数式事件抑制 ref：写入 true 获取一次抑制（+1），false 释放一次（-1），
 * 读取 current 表示计数是否大于 0
 *
 * 共用单布尔会让先完成的流程提前释放抑制窗口（例如观众加入的缓冲下载
 * 与一次普通状态同步重叠时，后者完成即解除前者），改用计数即可
 * 每个异步流程应 true/false 成对出现，用 try/finally 保证
 *
 * 租约安全阀：每次获取记时间戳，超过 SUPPRESS_LEASE_MS 未释放的自动过期，
 * 防止漏释放造成永久抑制（症状是观众不再跟随房主）
 */
import type { MutableRefObject } from 'react'

/** 单次抑制租约上限，缓冲模式的整片下载通常在数分钟内完成 */
const SUPPRESS_LEASE_MS = 5 * 60 * 1000

/** 计数式抑制 ref 的内部结构 */
interface CountedSuppressRef extends MutableRefObject<boolean> {
  __suppressStamps: number[]
}

/** 创建计数式抑制 ref，接口与普通 useRef(boolean) 兼容 */
export function createSuppressRef(): MutableRefObject<boolean> {
  const holder = {
    __suppressStamps: [] as number[],
  } as CountedSuppressRef
  Object.defineProperty(holder, 'current', {
    get: () => {
      const now = Date.now()
      // 租约安全阀：清理超时未释放的获取
      while (
        holder.__suppressStamps.length > 0 &&
        now - holder.__suppressStamps[0] > SUPPRESS_LEASE_MS
      ) {
        holder.__suppressStamps.shift()
        console.warn(
          '[suppression] 检测到超时未释放的抑制（可能存在 acquire/release 不配对），已自动过期'
        )
      }
      return holder.__suppressStamps.length > 0
    },
    set: (v: boolean) => {
      if (v) {
        holder.__suppressStamps.push(Date.now())
      } else if (holder.__suppressStamps.length > 0) {
        // 释放最早一次获取，与 acquire 的 FIFO 顺序对应
        holder.__suppressStamps.shift()
      }
    },
  })
  return holder
}

/**
 * 强制清零抑制计数，仅在新加载代际等全局重置点调用（loadMovie、reloadBilibili、
 * previewPlay 启动时）：旧流程的抑制已作废，清零可避免悬挂计数造成永久抑制
 * 非计数式 ref 直接置 false
 */
export function resetSuppression(ref: MutableRefObject<boolean>): void {
  const holder = ref as CountedSuppressRef
  if (Array.isArray(holder.__suppressStamps)) {
    holder.__suppressStamps.length = 0
  } else {
    ref.current = false
  }
}
