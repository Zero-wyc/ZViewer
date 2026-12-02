/**
 * 播放进度按需订阅：timeupdate 以 4-8Hz 写 store，本 hook 量化快照后才重渲染
 * 档位用 2 的幂次（0.25/0.5/1s），避免浮点取整噪声影响 Object.is
 */
import { useSyncExternalStore } from 'react'
import { useMusicStore } from '../store'

/** 订阅 store，由快照函数决定是否重渲染 */
export const subscribePositionSec = (onStoreChange: () => void) =>
  useMusicStore.subscribe(onStoreChange)

/** 量化读取当前进度（getSnapshot） */
const quantized = (quantumSec: number): number => {
  const p = useMusicStore.getState().positionSec
  return Math.round(p / quantumSec) * quantumSec
}

/**
 * 订阅播放进度（量化）。
 * @param quantumSec 快照档位（秒）：仅当跨过一档时触发重渲染。默认 0.25s。
 */
export function usePlaybackPosition(quantumSec: 0.25 | 0.5 | 1 = 0.25): number {
  return useSyncExternalStore(
    subscribePositionSec,
    () => quantized(quantumSec),
    () => 0
  )
}

/** 命令式读取当前播放进度（事件回调 / interval 内使用，不触发渲染） */
export function getPositionSec(): number {
  return useMusicStore.getState().positionSec
}
