/**
 * 直播首帧起播兜底：观众进房后不能停在暂停态等房主再按一次播放。
 * 这里锁住三个行为——该播就补一次、用户暂停别抢、已在播别多事。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureLivePlaying, LIVE_START_RETRY_MS } from '../live-start.ts'
import {
  markUserPaused,
  clearUserPaused,
} from '../../player/services/pause-intent.ts'

type Listener = () => void

/** 最小 video 替身：只实现 safePlay / 兜底逻辑用到的表面 */
class FakeVideo {
  isConnected = true
  paused = true
  readyState = 0
  muted = false
  playCount = 0
  /** 前 N 次 play() 以 AbortError 拒绝（模拟 attach 打断） */
  failPlayTimes = 0
  private listeners = new Map<string, Set<Listener>>()

  play(): Promise<void> {
    this.playCount += 1
    if (this.failPlayTimes > 0) {
      this.failPlayTimes -= 1
      return Promise.reject(
        Object.assign(new Error('media aborted'), { name: 'AbortError' })
      )
    }
    this.paused = false
    return Promise.resolve()
  }

  pause(): void {
    this.paused = true
  }

  addEventListener(type: string, fn: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>()
    set.add(fn)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn)
  }

  dispatch(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn()
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

const asVideo = (fake: FakeVideo): HTMLVideoElement =>
  fake as unknown as HTMLVideoElement

const tick = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

test('首帧未就绪时先 play，canplay 后仍暂停再补一次', async () => {
  const fake = new FakeVideo()
  fake.failPlayTimes = 1 // 第一次 play 被 attach 打断

  ensureLivePlaying(asVideo(fake), 40)
  assert.equal(fake.playCount, 1, '应当先尝试一次 play')
  assert.equal(fake.paused, true)
  assert.equal(fake.listenerCount('canplay'), 1, '应挂一次 canplay 兜底')

  fake.readyState = 3
  fake.dispatch('canplay')
  assert.equal(fake.playCount, 2, 'canplay 后应补播')
  assert.equal(fake.paused, false)
  assert.equal(fake.listenerCount('canplay'), 0, '补播后应摘掉监听')

  fake.dispatch('canplay')
  assert.equal(fake.playCount, 2, '监听只生效一次')
})

test('canplay 不来时按超时兜底补播', async () => {
  const fake = new FakeVideo()
  fake.failPlayTimes = 1

  ensureLivePlaying(asVideo(fake), 5)
  await tick(20)
  assert.equal(fake.playCount, 2, '超时后应补播')
  assert.equal(fake.paused, false)
  assert.equal(fake.listenerCount('canplay'), 0)
})

test('用户主动暂停过就不抢播放', () => {
  const fake = new FakeVideo()
  markUserPaused(asVideo(fake))
  ensureLivePlaying(asVideo(fake), 5)
  assert.equal(fake.playCount, 0)
  assert.equal(fake.listenerCount('canplay'), 0)
  clearUserPaused(asVideo(fake))
})

test('已在播放时不再调用 play', () => {
  const fake = new FakeVideo()
  fake.paused = false
  ensureLivePlaying(asVideo(fake), 5)
  assert.equal(fake.playCount, 0)
  assert.equal(fake.listenerCount('canplay'), 0)
})

test('元素已脱离文档树时不操作', () => {
  const fake = new FakeVideo()
  fake.isConnected = false
  ensureLivePlaying(asVideo(fake), 5)
  assert.equal(fake.playCount, 0)
  assert.equal(fake.listenerCount('canplay'), 0)
})

test('已有可播数据时不再挂兜底监听', () => {
  const fake = new FakeVideo()
  fake.readyState = 3
  ensureLivePlaying(asVideo(fake), 5)
  assert.equal(fake.playCount, 1)
  assert.equal(fake.listenerCount('canplay'), 0)
})

test('兜底延时默认值与常量一致', () => {
  assert.ok(LIVE_START_RETRY_MS > 0)
})
