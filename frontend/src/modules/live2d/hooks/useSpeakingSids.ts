import { useEffect, useState } from 'react'
import { LIVE2D_FACE_TTL_MS, LIVE2D_SPEAKING_POLL_MS } from '../constants'
import { isVoiceSpeaking, listEntries } from '../core/scene'

/**
 * 当前说话成员的 sid 集合
 *
 * 数据源是驱动角色嘴部的语音电平，标签高亮与嘴型不会矛盾。电平是 5Hz 连续值，
 * 这里只在成员进出说话状态时返回新集合，说话期间引用不变，不触发重渲染。
 */
export function useSpeakingSids(): ReadonlySet<string> {
  const [speaking, setSpeaking] = useState<ReadonlySet<string>>(
    () => new Set<string>()
  )

  useEffect(() => {
    const timer = window.setInterval(() => {
      const next = new Set<string>()
      for (const entry of listEntries()) {
        if (isVoiceSpeaking(entry, LIVE2D_FACE_TTL_MS)) next.add(entry.peer.sid)
      }
      setSpeaking((prev) => (sameSet(prev, next) ? prev : next))
    }, LIVE2D_SPEAKING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [])

  return speaking
}

/** 集合等价判断，人数少，直接比元素 */
function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}
