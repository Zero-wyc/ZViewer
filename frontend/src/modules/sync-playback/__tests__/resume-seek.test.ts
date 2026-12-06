/**
 * 恢复播放位置：attach 刚完成时原生 MP4 的 seekable 可能为空，
 * 直接写 currentTime 会被浏览器丢弃（读回来还是 0）。
 * 这里锁住三个行为——到位不写、没就绪要等、回弹要一直重试到超时。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { seekToResumeTime } from '../services/resume-seek.ts'

type SeekableRange = {
  length: number
  start: (i: number) => number
  end: (i: number) => number
}

class FakeVideo {
  readyState = 1
  currentTimeValue = 0
  seekableEnd = 0
  seekableCount = 0
  /** 第 N 次写入才生效，用于模拟区间晚就绪 */
  acceptSeekAfterWrites = 0
  writeCount = 0

  get currentTime(): number {
    return this.currentTimeValue
  }
  set currentTime(value: number) {
    this.writeCount += 1
    if (this.writeCount > this.acceptSeekAfterWrites) {
      this.currentTimeValue = value
    }
  }
  get seekable(): SeekableRange {
    return {
      length: this.seekableCount,
      start: () => 0,
      end: () => this.seekableEnd,
    }
  }
}

function asVideo(v: FakeVideo): HTMLVideoElement {
  return v as unknown as HTMLVideoElement
}

test('目标为 0 时直接视为到位，不写 currentTime', async () => {
  const v = new FakeVideo()
  const ok = await seekToResumeTime(asVideo(v), 0, { timeoutMs: 50, pollMs: 5 })
  assert.equal(ok, true)
  assert.equal(v.writeCount, 0)
})

test('已经处于目标位置时不重复 seek', async () => {
  const v = new FakeVideo()
  v.currentTimeValue = 30
  const ok = await seekToResumeTime(asVideo(v), 30.1, {
    timeoutMs: 50,
    pollMs: 5,
  })
  assert.equal(ok, true)
  assert.equal(v.writeCount, 0)
})

test('seekable 覆盖目标时写入生效', async () => {
  const v = new FakeVideo()
  v.seekableCount = 1
  v.seekableEnd = 100
  const ok = await seekToResumeTime(asVideo(v), 42, {
    timeoutMs: 100,
    pollMs: 5,
  })
  assert.equal(ok, true)
  assert.equal(v.currentTimeValue, 42)
})

test('写在区间就绪前会回弹，就绪后重试成功', async () => {
  const v = new FakeVideo()
  // 前两次写入被丢弃（区间还没覆盖目标），第三次生效
  v.acceptSeekAfterWrites = 2
  v.seekableCount = 1
  v.seekableEnd = 10
  const timer = setTimeout(() => {
    v.seekableEnd = 100
  }, 20)
  try {
    const ok = await seekToResumeTime(asVideo(v), 50, {
      timeoutMs: 300,
      pollMs: 10,
    })
    assert.equal(ok, true)
    assert.equal(v.currentTimeValue, 50)
  } finally {
    clearTimeout(timer)
  }
})

test('一直不可 seek 时超时返回 false', async () => {
  const v = new FakeVideo()
  // 没有任何 seekable 区间，readyState 也不够
  v.readyState = 0
  v.acceptSeekAfterWrites = Number.POSITIVE_INFINITY
  const ok = await seekToResumeTime(asVideo(v), 20, {
    timeoutMs: 40,
    pollMs: 10,
  })
  assert.equal(ok, false)
})

test('readyState 够但 seekable 空时仍尝试写入', async () => {
  const v = new FakeVideo()
  v.readyState = 4
  const ok = await seekToResumeTime(asVideo(v), 15, {
    timeoutMs: 100,
    pollMs: 5,
  })
  assert.equal(ok, true)
  assert.equal(v.currentTimeValue, 15)
})
