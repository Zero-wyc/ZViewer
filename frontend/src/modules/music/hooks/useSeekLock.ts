/**
 * seek 等位锁：seek 只改 audio.currentTime，positionSec 要等下一次 timeupdate
 * 松手时展示值先用锁托住，实际进度追上解锁；2s 超时兜底
 * 进度条拖动、歌词点击、观众申请共用此锁
 */
import { useCallback, useEffect, useState } from 'react'

/** 等位锁超时兜底（毫秒）：超时后强制回落实际进度 */
const SEEK_LOCK_TIMEOUT_MS = 2000

export interface UseSeekLockOptions {
  /** 本地执行 seek（房主/有控制权时） */
  seek: (sec: number) => void
  /** 当前曲目 key（换曲后旧锁自动失效） */
  currentKey: string | null
}

export function useSeekLock({ seek, currentKey }: UseSeekLockOptions) {
  const [seekLock, setSeekLock] = useState<{
    key: string | null
    sec: number
  } | null>(null)

  /** 本地 seek + 挂锁（自己有权控制时） */
  const seekWithLock = useCallback(
    (time: number) => {
      seek(time)
      setSeekLock({ key: currentKey, sec: time })
    },
    [seek, currentKey]
  )

  /** 只挂锁不 seek（观众申请路径：实际跳转由房主端执行并广播回来） */
  const lockOnly = useCallback(
    (time: number) => {
      setSeekLock({ key: currentKey, sec: time })
    },
    [currentKey]
  )

  // seek 失败时实际进度追不上，超时后强制回落
  useEffect(() => {
    if (seekLock == null) return
    const timer = setTimeout(() => setSeekLock(null), SEEK_LOCK_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [seekLock])

  return { seekLock, seekWithLock, lockOnly }
}
