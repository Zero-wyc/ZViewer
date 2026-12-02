import { useCallback, useRef } from 'react'
import { useMusicStore, musicItemKey, activeQueueOf } from '../store'
import type { MusicQueueItem } from '../types'

/** Fisher-Yates 洗牌（返回打乱后的新数组；元素为曲目 key） */
function shuffleKeys(keys: string[]): string[] {
  const arr = keys.slice()
  for (let i = 0; i < arr.length; i++) {
    const j = Math.floor(Math.random() * (i + 1))
    const t = arr[i]
    arr[i] = arr[j]
    arr[j] = t
  }
  return arr
}

/** 判断两组曲目 key 是否为同一集合（多重集比较，忽略顺序） */
function isSameKeySet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const sa = [...a].sort()
  const sb = [...b].sort()
  return sa.every((id, i) => id === sb[i])
}

/**
 * 队列推进：位置锚点、洗牌序列、按播放模式算切歌目标与预载窥探
 * 状态全从 useMusicStore.getState() 实时读，零 props 依赖
 */
export function useQueueAdvance() {
  /**
   * 当前曲目在活动队列中的位置锚点（-1 未知）
   * 队列可含重复条目，按 key 只能锚到首个；用索引推进才能越过重复项
   */
  const currentQueueIdxRef = useRef(-1)
  const shuffleListRef = useRef<string[] | null>(null)
  const shufflePosRef = useRef(-1)

  /** 优先用索引锚点（校验 key 一致），失效时回落到 key 首个匹配 */
  const resolveCurrentIndex = useCallback((): number => {
    const { currentKey } = useMusicStore.getState()
    const queue = activeQueueOf(useMusicStore.getState())
    const keys = queue.map((item) => musicItemKey(item))
    const anchored = currentQueueIdxRef.current
    if (
      currentKey != null &&
      anchored >= 0 &&
      anchored < keys.length &&
      keys[anchored] === currentKey
    ) {
      return anchored
    }
    const idx = currentKey == null ? -1 : keys.indexOf(currentKey)
    currentQueueIdxRef.current = idx
    return idx
  }, [])

  /** 预载窥探：与 next 同解析逻辑但不推进洗牌指针；一轮末尾不预载 */
  const peekNextSong = useCallback((): MusicQueueItem | null => {
    const { playMode } = useMusicStore.getState()
    const queue = activeQueueOf(useMusicStore.getState())
    if (queue.length === 0) return null
    if (playMode === 'repeat-one') return null
    if (playMode !== 'shuffle') {
      if (queue.length === 1) return queue[0]
      const idx = resolveCurrentIndex()
      if (idx === -1) return queue[0]
      if (playMode === 'order') {
        return idx + 1 < queue.length ? queue[idx + 1] : null
      }
      return queue[(idx + 1) % queue.length]
    }
    const list = shuffleListRef.current
    if (!list || list.length === 0) return null
    if (list.length === 1) {
      return queue.find((item) => musicItemKey(item) === list[0]) ?? null
    }
    if (shufflePosRef.current >= list.length - 1) return null
    const nextKey = list[shufflePosRef.current + 1]
    return queue.find((item) => musicItemKey(item) === nextKey) ?? null
  }, [resolveCurrentIndex])

  /** 确保洗牌序列与当前队列一致；队列变化或锚点漂移时重建并重锚 */
  const ensureShuffleList = useCallback(() => {
    const { currentKey } = useMusicStore.getState()
    // 序列基于当前源的活动队列，跨源自动重建
    const queueKeys = activeQueueOf(useMusicStore.getState()).map((item) =>
      musicItemKey(item)
    )
    if (queueKeys.length === 0) {
      shuffleListRef.current = null
      shufflePosRef.current = -1
      return
    }
    const list = shuffleListRef.current
    if (list && isSameKeySet(list, queueKeys)) {
      // 队列未变时重锚，手动切歌会使指针漂移
      if (currentKey == null) {
        shufflePosRef.current = -1
        return
      }
      const idx = list.indexOf(currentKey)
      shufflePosRef.current = idx >= 0 ? idx : -1
      return
    }
    const nextList = shuffleKeys(queueKeys)
    if (currentKey != null) {
      const curIdx = nextList.indexOf(currentKey)
      if (curIdx > 0) {
        nextList.splice(curIdx, 1)
        nextList.unshift(currentKey)
      }
      shufflePosRef.current = curIdx >= 0 ? 0 : -1
    } else {
      shufflePosRef.current = -1
    }
    shuffleListRef.current = nextList
  }, [])

  /**
   * 按播放模式算 next/prev 目标
   * sequence/repeat-one 按队列顺序循环；shuffle 沿洗牌序列推进，新一轮不以刚播曲目开头
   */
  const computeTargetSong = useCallback(
    (direction: 'next' | 'prev'): MusicQueueItem | null => {
      const { currentKey, playMode } = useMusicStore.getState()
      // 在当前源的活动队列内推进
      const queue = activeQueueOf(useMusicStore.getState())
      if (queue.length === 0) return null

      const findByKey = (key: string | null): MusicQueueItem | null =>
        key == null
          ? null
          : (queue.find((item) => musicItemKey(item) === key) ?? null)

      // 洗牌序列以 key 为元素，解析后把锚点对齐到返回实例
      const anchorTo = (item: MusicQueueItem | null): MusicQueueItem | null => {
        if (item != null) currentQueueIdxRef.current = queue.indexOf(item)
        return item
      }

      if (playMode !== 'shuffle') {
        // 按位置推进才能越过重复条目；按 key 会折回首个实例
        if (queue.length === 1) {
          currentQueueIdxRef.current = 0
          return queue[0]
        }
        const idx = resolveCurrentIndex()
        if (idx === -1) {
          currentQueueIdxRef.current = 0
          return queue[0]
        }
        if (playMode === 'order') {
          if (direction === 'next') {
            if (idx + 1 >= queue.length) return null
            currentQueueIdxRef.current = idx + 1
            return queue[idx + 1]
          }
          if (idx - 1 >= 0) {
            currentQueueIdxRef.current = idx - 1
            return queue[idx - 1]
          }
          currentQueueIdxRef.current = 0
          return queue[0]
        }
        const targetIdx =
          direction === 'next'
            ? (idx + 1) % queue.length
            : (idx - 1 + queue.length) % queue.length
        currentQueueIdxRef.current = targetIdx
        return queue[targetIdx]
      }

      // 随机模式
      ensureShuffleList()
      const list = shuffleListRef.current
      if (!list || list.length === 0) return null
      if (list.length === 1) return anchorTo(findByKey(list[0]))
      if (direction === 'next') {
        if (shufflePosRef.current >= list.length - 1) {
          // 一轮结束后重洗，新一轮不以刚播曲目开头
          const nextList = shuffleKeys(list)
          if (currentKey != null && nextList[0] === currentKey) {
            const swapIdx = nextList.findIndex((k) => k !== currentKey)
            if (swapIdx > 0) {
              const t = nextList[0]
              nextList[0] = nextList[swapIdx]
              nextList[swapIdx] = t
            }
          }
          shuffleListRef.current = nextList
          shufflePosRef.current = 0
          return anchorTo(findByKey(nextList[0]))
        }
        shufflePosRef.current += 1
        return anchorTo(findByKey(list[shufflePosRef.current]))
      }
      // 序列头部回退到当前曲目
      if (shufflePosRef.current > 0) {
        shufflePosRef.current -= 1
        return anchorTo(findByKey(list[shufflePosRef.current]))
      }
      return anchorTo(findByKey(currentKey))
    },
    [ensureShuffleList, resolveCurrentIndex]
  )

  /** 洗牌序列失效：切模式、队列变化或卸载时调用，下次惰性重建 */
  const resetShuffle = useCallback(() => {
    shuffleListRef.current = null
    shufflePosRef.current = -1
  }, [])

  return {
    /** 位置锚点 ref（loadAndPlaySong 按引用在活动队列中定位播放实例） */
    currentQueueIdxRef,
    /** 预载目标窥探（音频引擎无缝衔接配置用） */
    peekNextSong,
    /** 按播放模式计算 next/prev 目标条目 */
    computeTargetSong,
    /** 洗牌序列失效重置 */
    resetShuffle,
  }
}
