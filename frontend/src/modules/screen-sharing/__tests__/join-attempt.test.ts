/**
 * 加入任务协调器单测：代际隔离、取消清理定时器、重试上限与收尾定时器生命周期
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  JOIN_RETRY_LIMIT,
  JoinAttemptCoordinator,
} from '../core/join-attempt.ts'

function createScheduler() {
  let seq = 0
  const pending = new Map<number, { fn: () => void; delay: number }>()
  return {
    scheduler: {
      setTimeout: (fn: () => void, delay: number) => {
        const id = ++seq
        pending.set(id, { fn, delay })
        return id
      },
      clearTimeout: (handle: unknown) => {
        pending.delete(handle as number)
      },
    },
    runAll: () => {
      const entries = [...pending.entries()]
      pending.clear()
      for (const [, item] of entries) item.fn()
    },
    pendingCount: () => pending.size,
  }
}

describe('JoinAttemptCoordinator', () => {
  it('只认当前任务与当前房间，新任务取代旧任务', () => {
    const coordinator = new JoinAttemptCoordinator()
    const first = coordinator.begin('room-a', '')
    assert.equal(coordinator.isActive(first, 'room-a'), true)
    assert.equal(coordinator.isActive(first, 'room-b'), false)

    const second = coordinator.begin('room-b', 'secret')
    assert.equal(coordinator.isActive(first, 'room-a'), false)
    assert.equal(first.cancelled, true)
    assert.equal(coordinator.isActive(second, 'room-b'), true)
    assert.ok(second.id > first.id)
  })

  it('取消会返回任务并清理其定时器', () => {
    const { scheduler, runAll, pendingCount } = createScheduler()
    const coordinator = new JoinAttemptCoordinator(scheduler)
    const attempt = coordinator.begin('room-a', '')
    let fired = 0
    assert.equal(
      coordinator.scheduleRetry(attempt, 1500, () => {
        fired += 1
      }),
      true
    )
    assert.equal(pendingCount(), 1)

    const cancelled = coordinator.cancel()
    assert.equal(cancelled, attempt)
    assert.equal(attempt.cancelled, true)
    assert.equal(pendingCount(), 0)
    runAll()
    assert.equal(fired, 0)
  })

  it('重试次数受上限约束且只触发当前有效任务', () => {
    const { scheduler, runAll } = createScheduler()
    const coordinator = new JoinAttemptCoordinator(scheduler)
    const attempt = coordinator.begin('room-a', '')
    for (let i = 0; i < JOIN_RETRY_LIMIT; i += 1) {
      let fired = 0
      assert.equal(
        coordinator.scheduleRetry(attempt, 1500, () => {
          fired += 1
        }),
        true
      )
      runAll()
      assert.equal(fired, 1)
    }
    assert.equal(attempt.retries, JOIN_RETRY_LIMIT)
    assert.equal(
      coordinator.scheduleRetry(attempt, 1500, () => {
        assert.fail('超过上限不应再安排重试')
      }),
      false
    )
  })

  it('任务被取消后，已安排的重试不会执行', () => {
    const { scheduler, runAll } = createScheduler()
    const coordinator = new JoinAttemptCoordinator(scheduler)
    const attempt = coordinator.begin('room-a', '')
    let retried = 0
    coordinator.scheduleRetry(attempt, 1500, () => {
      retried += 1
    })
    coordinator.cancel()
    assert.equal(coordinator.isActive(attempt, 'room-a'), false)
    // cancel 已清理定时器，再 runAll 不应触发
    runAll()
    assert.equal(retried, 0)
  })

  it('finish 结束当前任务并清理定时器，收尾跳转仍可安排且可被统一清理', () => {
    const { scheduler, runAll, pendingCount } = createScheduler()
    const coordinator = new JoinAttemptCoordinator(scheduler)
    const attempt = coordinator.begin('room-a', '')
    const retry = coordinator.scheduleRetry(attempt, 1500, () => {
      assert.fail('finish 应清理重试定时器')
    })
    assert.equal(retry, true)
    coordinator.finish(attempt)
    assert.equal(coordinator.current, null)
    assert.equal(pendingCount(), 0)

    let redirected = 0
    assert.equal(
      coordinator.schedule(attempt, 2000, () => {
        redirected += 1
      }),
      true
    )
    assert.equal(pendingCount(), 1)
    // 切房 / 卸载时统一清理收尾定时器，迟到的跳转不会发生
    coordinator.cancelTimers()
    runAll()
    assert.equal(redirected, 0)
  })

  it('finish 失败任务不影响后续任务；旧任务的迟到安排不会执行', () => {
    const { scheduler, runAll } = createScheduler()
    const coordinator = new JoinAttemptCoordinator(scheduler)
    const stale = coordinator.begin('room-a', '')
    const current = coordinator.begin('room-b', '')

    assert.equal(coordinator.finish(stale), false)
    assert.equal(coordinator.current, current)

    let staleFired = 0
    assert.equal(
      coordinator.schedule(stale, 2000, () => {
        staleFired += 1
      }),
      false
    )
    assert.equal(coordinator.finish(current), true)
    runAll()
    assert.equal(staleFired, 0)
  })
})
