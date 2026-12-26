/**
 * 加入房间任务协调器：每次 request-join 生成代际递增的 JoinAttempt。
 * 切房、卸载、重连或重新提交都会取消旧任务并清理其定时器，
 * 旧任务的 ack / 定时回调凭代际校验直接丢弃，避免把上一房间的状态写进当前房间。
 */

export interface JoinAttempt {
  /** 单调递增代际 */
  readonly id: number
  /** 本次任务目标房间 */
  readonly roomId: string
  password: string
  /** 已进行的 ALREADY_IN_ROOM 重试次数 */
  retries: number
  cancelled: boolean
}

interface Scheduler {
  setTimeout: (fn: () => void, delay: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultScheduler: Scheduler = {
  setTimeout: (fn, delay) => globalThis.setTimeout(fn, delay),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** ALREADY_IN_ROOM 最多重试次数：覆盖旧 socket 断开判定的延迟 */
export const JOIN_RETRY_LIMIT = 3

export class JoinAttemptCoordinator {
  private seq = 0
  private active: JoinAttempt | null = null
  private timers = new Set<unknown>()
  private readonly scheduler: Scheduler

  constructor(scheduler: Scheduler = defaultScheduler) {
    this.scheduler = scheduler
  }

  /** 开始新任务：取消旧任务与全部定时器 */
  begin(roomId: string, password: string): JoinAttempt {
    this.cancelTimers()
    if (this.active) this.active.cancelled = true
    const attempt: JoinAttempt = {
      id: ++this.seq,
      roomId,
      password,
      retries: 0,
      cancelled: false,
    }
    this.active = attempt
    return attempt
  }

  /** 当前尚未结束的任务 */
  get current(): JoinAttempt | null {
    return this.active
  }

  /** 任务仍是当前任务且目标仍是当前 URL 房间 */
  isActive(attempt: JoinAttempt, currentRoomId: string | undefined): boolean {
    return (
      this.active === attempt &&
      !attempt.cancelled &&
      attempt.roomId === currentRoomId
    )
  }

  /** 正常结束任务（加入成功/失败/被拒），只对当前任务生效 */
  finish(attempt: JoinAttempt): boolean {
    if (this.active !== attempt) return false
    this.active = null
    this.cancelTimers()
    return true
  }

  /** 取消当前任务与定时器，返回被取消的任务供调用方通知后端撤回审批 */
  cancel(): JoinAttempt | null {
    this.cancelTimers()
    const attempt = this.active
    this.active = null
    if (attempt) attempt.cancelled = true
    return attempt
  }

  /** 安排一次重试；超过上限或任务已失效返回 false */
  scheduleRetry(attempt: JoinAttempt, delay: number, fn: () => void): boolean {
    if (this.active !== attempt || attempt.cancelled) return false
    if (attempt.retries >= JOIN_RETRY_LIMIT) return false
    attempt.retries += 1
    return this.schedule(attempt, delay, fn)
  }

  /** 安排延迟动作（如拒绝后跳转首页），随任务取消自动清理 */
  schedule(attempt: JoinAttempt, delay: number, fn: () => void): boolean {
    // finish 之后（任务已不再是 active）仍可安排收尾动作，只要任务没被取消/取代
    if (attempt.cancelled) return false
    const handle = this.scheduler.setTimeout(() => {
      this.timers.delete(handle)
      if (!attempt.cancelled) fn()
    }, delay)
    this.timers.add(handle)
    return true
  }

  cancelTimers(): void {
    for (const handle of this.timers) this.scheduler.clearTimeout(handle)
    this.timers.clear()
  }
}
