import { useEffect, useRef, useCallback } from 'react'
import { useSocket } from './useSocket'
import { useAuthStore } from '@/store/authStore'
import { useCliAgentStore } from '@/store/cliAgentStore'
import { getApiUrl } from '@/lib/api'
import { t } from '@/i18n'

/** 本地 CLI 默认端口 */
export const CLI_DEFAULT_PORT = 9333
/** 本地 CLI 健康检查地址 */
export const CLI_HEALTH_URL = `http://127.0.0.1:${CLI_DEFAULT_PORT}/health`

/**
 * 打开本地 CLI 配置页，带上当前服务器地址与登录用户名
 * CLI 按用户名归属注册，配置页据此把代理绑定到当前账号
 */
export function openCliSetupPage(): void {
  const url = new URL(`http://127.0.0.1:${CLI_DEFAULT_PORT}/`)
  url.searchParams.set('server', getApiUrl())
  const username = useAuthStore.getState().user?.username
  if (username) url.searchParams.set('user', username)
  window.open(url.toString(), '_blank', 'noopener,noreferrer')
}
/** 健康检查轮询间隔（毫秒） */
const HEALTH_POLL_INTERVAL_MS = 5000

/**
 * 当前页面是否运行在本地环境：只有 http 本地页面才检查 127.0.0.1
 * 远程访问时 127.0.0.1 指向访问者自己的设备，轮询只会刷屏报错
 */
function isLocalPage(): boolean {
  if (typeof window === 'undefined') return false
  const { protocol, hostname } = window.location
  if (protocol === 'https:') return false
  const h = hostname.toLowerCase()
  if (h === 'localhost' || h === '[::1]' || h.endsWith('.local')) return true
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31)
  )
}

interface CliAgentAvailablePayload {
  socketId: string
  proxyUrl: string
  agent?: string
  version?: string
  user?: string
}

interface CliAgentsPayload {
  roomId?: string
  agents: CliAgentAvailablePayload[]
}

/**
 * 检测本地 CLI 代理并订阅代理注册事件
 *
 * 代理在服务器上全局注册，一个实例对所有房间可用；列表按 user 字段过滤，
 * 只保留无归属或归属当前用户的代理。proxyUrl 一律归一化为 127.0.0.1，
 * 端口各不相同，误用会连接失败
 */
export function useCliAgent() {
  const { socket, connected } = useSocket()
  const username = useAuthStore((s) => s.user?.username)
  const {
    localOnline,
    agents,
    localError,
    isLoadingAgents,
    setLocalOnline,
    setAgents,
    addAgent,
    removeAgent,
    setIsLoadingAgents,
  } = useCliAgentStore()

  const healthAbortRef = useRef<AbortController | null>(null)
  const healthTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  /** 执行一次本地健康检查 */
  const checkHealth = useCallback(async () => {
    if (healthAbortRef.current) {
      healthAbortRef.current.abort()
    }
    const controller = new AbortController()
    healthAbortRef.current = controller

    try {
      const res = await fetch(CLI_HEALTH_URL, {
        method: 'GET',
        signal: controller.signal,
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const data = (await res.json()) as { ok?: boolean; agent?: string }
      if (data.ok) {
        setLocalOnline(true, null)
      } else {
        setLocalOnline(false, t('本地 CLI 响应异常'))
      }
    } catch (err) {
      const message =
        err instanceof Error
          ? err.name === 'AbortError'
            ? t('健康检查已取消')
            : err.message
          : t('本地 CLI 连接失败')
      setLocalOnline(false, message)
    }
  }, [setLocalOnline])

  /**
   * 仅保留无 user 或 user 等于当前用户的代理；未登录时不过滤
   */
  const filterVisibleAgents = useCallback(
    (list: CliAgentAvailablePayload[]): CliAgentAvailablePayload[] => {
      if (!username) return list
      return list.filter((a) => !a.user || a.user === username)
    },
    [username]
  )

  /** 向后端请求全局 CLI 代理列表 */
  const listAgents = useCallback(() => {
    if (!socket || !connected) return
    setIsLoadingAgents(true)
    socket.emit('cli-list-agents')
  }, [socket, connected, setIsLoadingAgents])

  // 本地健康检查轮询，仅限浏览器本地页面
  useEffect(() => {
    if (!isLocalPage()) {
      setLocalOnline(false, null)
      return
    }

    // 立即检查一次，再启动轮询
    void checkHealth()
    healthTimerRef.current = setInterval(() => {
      void checkHealth()
    }, HEALTH_POLL_INTERVAL_MS)

    return () => {
      if (healthTimerRef.current) {
        clearInterval(healthTimerRef.current)
        healthTimerRef.current = null
      }
      if (healthAbortRef.current) {
        healthAbortRef.current.abort()
        healthAbortRef.current = null
      }
    }
  }, [checkHealth, setLocalOnline])

  // 每 3 秒刷新代理列表，CLI 重连或前端晚挂载时也能尽快拿到 agents
  const agentsTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  useEffect(() => {
    if (!socket || !connected) return

    // 立即拉取一次，再启动 3 秒轮询
    listAgents()
    agentsTimerRef.current = setInterval(() => {
      listAgents()
    }, 3000)

    return () => {
      if (agentsTimerRef.current) {
        clearInterval(agentsTimerRef.current)
        agentsTimerRef.current = null
      }
    }
  }, [socket, connected, listAgents])

  // 代理上线、下线与列表：全局广播，按用户名过滤归属
  useEffect(() => {
    if (!socket) return

    const handleAvailable = (payload: CliAgentAvailablePayload) => {
      if (!payload?.socketId) return
      if (filterVisibleAgents([payload]).length === 0) return
      addAgent(payload)
    }

    const handleUnavailable = (payload: { socketId: string }) => {
      removeAgent(payload.socketId)
    }

    const handleAgents = (payload: CliAgentsPayload) => {
      if (!payload || !Array.isArray(payload.agents)) return
      setAgents(filterVisibleAgents(payload.agents))
      setIsLoadingAgents(false)
    }

    socket.on('cli-agent-available', handleAvailable)
    socket.on('cli-agent-unavailable', handleUnavailable)
    socket.on('cli-agents', handleAgents)

    // 连接成功后立即拉取一次代理列表
    if (connected) {
      listAgents()
    }

    return () => {
      socket.off('cli-agent-available', handleAvailable)
      socket.off('cli-agent-unavailable', handleUnavailable)
      socket.off('cli-agents', handleAgents)
    }
  }, [
    socket,
    connected,
    addAgent,
    removeAgent,
    setAgents,
    setIsLoadingAgents,
    listAgents,
    filterVisibleAgents,
  ])

  // socket 重连后重新拉取代理列表
  useEffect(() => {
    if (connected) {
      listAgents()
    }
  }, [connected, listAgents])

  // 有已注册的代理即为可用，不依赖 localOnline：
  // 健康检查可能被 CORS 等策略挡住，实际不可用时 fetch 会报错
  const selectedAgent = agents[0] ?? null
  const available = agents.length > 0

  return {
    /** 本地 CLI 是否在线 */
    localOnline,
    /** 服务器上是否有归属可用的 CLI 代理 */
    hasAgent: agents.length > 0,
    /** 有归属可用的代理即可投入使用 */
    available,
    /** 推荐使用的代理 URL（取第一个可用代理） */
    proxyUrl: selectedAgent?.proxyUrl ?? null,
    /** 代理元信息 */
    agentInfo: selectedAgent,
    /** 最近一次本地健康检查错误 */
    localError,
    /** 是否正在从后端拉取代理列表 */
    isLoadingAgents,
    /** 手动刷新代理列表 */
    refreshAgents: listAgents,
  }
}
