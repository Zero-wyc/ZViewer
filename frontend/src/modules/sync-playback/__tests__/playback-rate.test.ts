import assert from 'node:assert/strict'
import test from 'node:test'
import {
  normalizePlaybackRate,
  formatPlaybackRate,
} from '../services/playback-rate.ts'
import { getHeartbeatCorrection } from '../services/seek-strategy.ts'

test('倍速归一与格式化消除浮点累加长尾', () => {
  let rate = 1
  for (let i = 0; i < 6; i++) rate += 0.1
  assert.equal(rate, 1.6000000000000005)
  assert.equal(normalizePlaybackRate(rate), 1.6)
  assert.equal(formatPlaybackRate(rate), '1.6')
  assert.equal(formatPlaybackRate(1), '1')
  assert.equal(formatPlaybackRate(0.75), '0.75')
  assert.equal(formatPlaybackRate(1.25), '1.25')
  assert.equal(formatPlaybackRate(0), '1')
  assert.equal(formatPlaybackRate(Number.NaN), '1')
})

test('观众软同步追赶输出不产生新的浮点长尾', () => {
  const state = { currentTime: 30, playbackRate: 1.05, isPlaying: true }
  const correction = getHeartbeatCorrection(25, state, false)
  assert.deepEqual(correction, { playbackRate: 1.15, seek: false })
  const label = formatPlaybackRate(correction.playbackRate!)
  assert.equal(label, '1.15')
  // 房主始终不改倍速
  assert.equal(getHeartbeatCorrection(25, state, true).playbackRate, null)
})
