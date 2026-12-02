import { useEffect, useRef } from 'react'
import { apiGet } from '@/lib/api'
import { useSocket } from '@/hooks/useSocket'
import { message } from '@/components/ui/message'
import { t } from '@/i18n'

interface HealthResponse {
  status: string
  timestamp: string
  /** 后端进程启动时间戳（毫秒），重启后变化 */
  startedAt: number
  /** supervisor 累计重启次数 */
  restartCount: number
}

/**
 * socket 重连时对比 /health 的 startedAt，后端重启过就提示
 * 首次连接只记录 startedAt，不提示
 */
export function useBackendHealth(): void {
  const { socket, connected } = useSocket()
  const lastStartedAtRef = useRef<number | null>(null)
  const wasConnectedRef = useRef(false)

  useEffect(() => {
    if (!socket) return

    const checkHealth = async (notifyOnRestart: boolean) => {
      try {
        const { data, ok } = await apiGet<HealthResponse>('/health')
        if (!ok || !data) return
        if (
          notifyOnRestart &&
          lastStartedAtRef.current !== null &&
          lastStartedAtRef.current !== data.startedAt
        ) {
          message.info(
            t('后端已自动重启（第 {{count}} 次），服务已恢复', {
              count: data.restartCount,
            })
          )
        }
        lastStartedAtRef.current = data.startedAt
      } catch {
        // 后端可能还在重启，忽略
      }
    }

    if (connected) {
      // 首次连接传 false，重连传 true
      void checkHealth(wasConnectedRef.current)
    }
    wasConnectedRef.current = connected
  }, [socket, connected])
}
