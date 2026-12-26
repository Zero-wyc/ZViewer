import assert from 'node:assert/strict'
import test from 'node:test'
import { getHeartbeatCorrection } from '../services/seek-strategy.ts'

const playing = { currentTime: 30, playbackRate: 1, isPlaying: true }

test('单人房的房主连续收到心跳，进度偏差不会逐次抬高房间倍速', () => {
  for (const playbackRate of [0.75, 1, 1.5, 2]) {
    const state = { ...playing, playbackRate }
    for (const lag of [4.5, 4.5, 6, -4, 7, 0]) {
      const correction = getHeartbeatCorrection(
        state.currentTime - lag,
        state,
        true
      )
      assert.equal(correction.playbackRate, null)
      assert.equal(correction.seek, false)
    }
  }
})

test('延迟的高倍速心跳不会覆盖房主已调回的 1 倍速，观众仍跟随房间', () => {
  const stale = { ...playing, playbackRate: 1.5 }
  for (const localTime of [30, 32.5, 34]) {
    const host = getHeartbeatCorrection(localTime, stale, true)
    assert.equal(host.playbackRate, null)
    assert.equal(host.seek, false)
    const viewer = getHeartbeatCorrection(localTime, stale, false)
    assert.equal(viewer.playbackRate, 1.5)
  }
})

test('房主回拖后收到同源旧心跳，不能跳回旧进度并回发 seek', () => {
  const stale = { ...playing, currentTime: 8.87, playbackRate: 1.5 }
  assert.deepEqual(getHeartbeatCorrection(1.32, stale, true), {
    playbackRate: null,
    seek: false,
  })
  assert.deepEqual(getHeartbeatCorrection(1.32, stale, false), {
    playbackRate: 1.5,
    seek: true,
  })
})

test('观众仅落后超过 3 秒且不超过 6 秒时临时加速，追上即恢复', () => {
  for (const localTime of [24, 25.5, 26.9]) {
    assert.deepEqual(getHeartbeatCorrection(localTime, playing, false), {
      playbackRate: 1.1,
      seek: false,
    })
  }
  for (const localTime of [27, 30, 33]) {
    assert.deepEqual(getHeartbeatCorrection(localTime, playing, false), {
      playbackRate: 1,
      seek: false,
    })
  }
})

test('观众领先、严重落后、暂停或达到追赶上限时以房间倍速直接校正', () => {
  const seek = { playbackRate: 1, seek: true }
  assert.deepEqual(getHeartbeatCorrection(34, playing, false), seek)
  assert.deepEqual(getHeartbeatCorrection(23.9, playing, false), seek)
  const paused = { ...playing, isPlaying: false }
  assert.deepEqual(getHeartbeatCorrection(26, paused, false), seek)
  for (const playbackRate of [2, 2.5]) {
    const state = { ...playing, playbackRate }
    assert.deepEqual(getHeartbeatCorrection(26, state, false), {
      playbackRate,
      seek: true,
    })
  }
})

test('直播和容差内的进度差不触发追赶或跳转', () => {
  for (const isHost of [true, false]) {
    const unchanged = { playbackRate: isHost ? null : 1, seek: false }
    const live = { ...playing, isLive: true }
    assert.deepEqual(getHeartbeatCorrection(26, live, isHost), unchanged)
    assert.deepEqual(getHeartbeatCorrection(1, live, isHost), unchanged)
    assert.deepEqual(getHeartbeatCorrection(27, playing, isHost), unchanged)
  }
})
