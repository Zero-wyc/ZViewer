/**
 * 只测 displayMediaOptions：不共享系统声时不能请求音频，
 * 否则浏览器共享选择器仍会显示声音开关
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { displayMediaOptions } from '../core/capture-options.ts'

describe('displayMediaOptions', () => {
  it('默认请求系统声，并要求不做语音处理', () => {
    const options = displayMediaOptions({ width: 1920 }) as Record<
      string,
      unknown
    >
    assert.equal(options.systemAudio, 'include')
    assert.equal(options.windowAudio, 'window')
    const audio = options.audio as Record<string, unknown>
    assert.equal(audio.echoCancellation, false)
    assert.equal(audio.noiseSuppression, false)
    assert.equal(audio.autoGainControl, false)
    assert.deepEqual(audio.channelCount, { ideal: 2 })
  })

  it('不共享系统声时完全不请求音频', () => {
    const options = displayMediaOptions({ width: 1920 }, false) as Record<
      string,
      unknown
    >
    assert.equal(options.audio, false)
    assert.equal(options.systemAudio, undefined)
    assert.deepEqual(options.video, { width: 1920 })
  })
})
