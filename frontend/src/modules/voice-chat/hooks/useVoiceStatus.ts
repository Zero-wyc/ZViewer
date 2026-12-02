/**
 * 语音可用性与承载链路：服务端返回的 backend 决定走 piik 还是 sfu
 * 加入前单独查询，媒体面未起时对端不会发 offer
 */
import { useEffect, useState } from 'react'

export type VoiceBackend = 'piik' | 'sfu'

interface VoiceStatus {
  available: boolean
  backend: VoiceBackend
}

const FALLBACK: VoiceStatus = { available: true, backend: 'sfu' }

export function useVoiceStatus(): VoiceStatus {
  const [status, setStatus] = useState<VoiceStatus>(FALLBACK)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    void (async () => {
      try {
        const res = await fetch('/api/voice/status', {
          signal: controller.signal,
        })
        const data = (await res.json()) as {
          available?: unknown
          backend?: unknown
        }
        if (cancelled) return
        setStatus({
          // 字段缺失按可用处理
          available: data.available !== false,
          backend: data.backend === 'piik' ? 'piik' : 'sfu',
        })
      } catch {
        if (!cancelled) setStatus(FALLBACK)
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [])

  return status
}

/** 只取后端类型 */
export function useVoiceBackend(): VoiceBackend {
  return useVoiceStatus().backend
}
