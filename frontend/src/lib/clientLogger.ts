/**
 * 拦截 console 与未捕获异常，批量上报到 /api/client-logs。
 * 日志模块故障不影响业务，保留原始 console 输出；生产默认只收 warn / error
 */

import { getApiUrl } from './api'

type LogLevel = 'log' | 'info' | 'warn' | 'error' | 'debug'

interface ClientLogEntry {
  level: LogLevel
  messages: unknown[]
  timestamp: string
  url?: string
  userAgent?: string
  roomId?: string
}

interface ClientLoggerOptions {
  /** 最低收集级别 */
  minLevel?: LogLevel
  /** 批量发送间隔（毫秒） */
  flushIntervalMs?: number
  /** 单条消息最大长度 */
  maxMessageLength?: number
  /** 单次批量最大条数 */
  maxBatchSize?: number
  /** 是否保留原始 console 输出 */
  preserveConsole?: boolean
}

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  log: 1,
  info: 2,
  warn: 3,
  error: 4,
}

const DEFAULT_OPTIONS: Required<ClientLoggerOptions> = {
  minLevel: 'warn',
  flushIntervalMs: 1000,
  maxMessageLength: 4000,
  maxBatchSize: 50,
  preserveConsole: true,
}

class ClientLogger {
  private options: Required<ClientLoggerOptions>
  private buffer: ClientLogEntry[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private originalConsole: Record<
    LogLevel,
    (...args: unknown[]) => void
  > | null = null
  private isSending = false

  constructor(options: ClientLoggerOptions = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options }
  }

  /** 拦截 console 与全局异常 */
  init(): void {
    if (this.originalConsole) return
    this.hijackConsole()
    this.hijackGlobalErrors()
    this.startPeriodicFlush()
  }

  /** 设置后续日志附加的房间 ID */
  setRoomId(roomId: string | null | undefined): void {
    this.roomId = roomId || undefined
  }

  private roomId: string | undefined

  /** 立即发送缓冲区日志 */
  flush(): void {
    if (this.buffer.length === 0 || this.isSending) return
    const batch = this.buffer.splice(0, this.options.maxBatchSize)
    this.send(batch)
  }

  private hijackConsole(): void {
    const levels: LogLevel[] = ['log', 'info', 'warn', 'error', 'debug']
    this.originalConsole = {} as Record<LogLevel, (...args: unknown[]) => void>

    for (const level of levels) {
      const original = console[level] as (...args: unknown[]) => void
      ;(this.originalConsole as Record<LogLevel, (...args: unknown[]) => void>)[
        level
      ] = original

      console[level] = (...args: unknown[]) => {
        try {
          original(...args)
        } catch {
        }

        if (this.shouldCollect(level)) {
          this.push(level, args)
        }
      }
    }
  }

  private hijackGlobalErrors(): void {
    const onError = (event: ErrorEvent) => {
      this.push('error', [
        '[未捕获异常]',
        event.message,
        event.filename,
        event.lineno,
        event.colno,
        event.error,
      ])
    }

    const onRejection = (event: PromiseRejectionEvent) => {
      this.push('error', ['[未处理 Promise 拒绝]', event.reason])
    }

    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
  }

  private shouldCollect(level: LogLevel): boolean {
    return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[this.options.minLevel]
  }

  private push(level: LogLevel, args: unknown[]): void {
    try {
      const entry: ClientLogEntry = {
        level,
        messages: this.serializeMessages(args),
        timestamp: new Date().toISOString(),
        url: typeof window !== 'undefined' ? window.location.href : undefined,
        userAgent:
          typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
        roomId: this.roomId,
      }
      this.buffer.push(entry)
      this.scheduleFlush()
    } catch {
    }
  }

  private serializeMessages(args: unknown[]): unknown[] {
    return args.map((arg) => {
      if (typeof arg === 'string') {
        return arg.length > this.options.maxMessageLength
          ? arg.slice(0, this.options.maxMessageLength) + '...[truncated]'
          : arg
      }
      if (
        arg === undefined ||
        arg === null ||
        typeof arg === 'number' ||
        typeof arg === 'boolean'
      ) {
        return arg
      }
      if (arg instanceof Error) {
        return {
          __type: 'Error',
          name: arg.name,
          message: arg.message,
          stack: arg.stack,
        }
      }
      try {
        const str = JSON.stringify(arg)
        if (str.length > this.options.maxMessageLength) {
          return str.slice(0, this.options.maxMessageLength) + '...[truncated]'
        }
        return arg
      } catch {
        return '[不可序列化对象]'
      }
    })
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, this.options.flushIntervalMs)
  }

  private startPeriodicFlush(): void {
    // 页面隐藏或卸载前发出剩余日志
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.flush()
      }
    })
    window.addEventListener('beforeunload', () => {
      this.flush()
    })
  }

  private async send(entries: ClientLogEntry[]): Promise<void> {
    if (entries.length === 0) return
    this.isSending = true
    try {
      // 用 getApiUrl() 避免相对路径请求发到 Vite dev server 而非后端
      await fetch(`${getApiUrl()}/api/client-logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ entries }),
        // keepalive 保证页面关闭时仍能发送
        keepalive: true,
      })
    } catch {
      // 网络失败不重试
    } finally {
      this.isSending = false
      // 期间产生的新日志继续调度发送
      if (this.buffer.length > 0) {
        this.scheduleFlush()
      }
    }
  }
}

let loggerInstance: ClientLogger | null = null

export function initClientLogger(options?: ClientLoggerOptions): ClientLogger {
  if (!loggerInstance) {
    loggerInstance = new ClientLogger(options)
    loggerInstance.init()
  }
  return loggerInstance
}

export function setClientLoggerRoomId(roomId: string | null | undefined): void {
  loggerInstance?.setRoomId(roomId)
}

export function getClientLogger(): ClientLogger | null {
  return loggerInstance
}
