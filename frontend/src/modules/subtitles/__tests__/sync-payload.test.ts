import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildSettingsPayload,
  createSettingsDebouncer,
  SUBTITLE_SETTINGS_DEBOUNCE_MS,
} from '../sync-payload.ts'

const sample = {
  enabled: true,
  activeIndex: 2,
  fontScale: 6.5,
  offset: -1.2,
  shiftX: 3,
  shiftY: -4,
  strokeWidth: 2,
  shadowBlur: 4,
  fontFamily: 'Noto Sans SC',
}

test('设置包只含标量，绝不带轨道内容', () => {
  // 故意塞进一个 tracks 字段：展开写法会把它带出去，这是拆分失效的典型形态
  const withTracks = { ...sample, tracks: [{ cues: [{ text: 'x' }] }] } as never
  const payload = buildSettingsPayload(withTracks)

  assert.equal('tracks' in (payload as unknown as Record<string, unknown>), false)
  assert.deepEqual(Object.keys(payload).sort(), Object.keys(sample).sort())
  assert.deepEqual(payload, sample)
})

test('设置包字段值与输入一致（不做转换/夹取）', () => {
  const payload = buildSettingsPayload(sample)
  assert.equal(payload.fontScale, 6.5)
  assert.equal(payload.offset, -1.2)
  assert.equal(payload.shiftY, -4)
  assert.equal(payload.fontFamily, 'Noto Sans SC')
})

test('防抖：窗口内多次 push 只发最后一档', async () => {
  const sent: (typeof sample)[] = []
  const d = createSettingsDebouncer<typeof sample>((p) => sent.push(p), 20)

  for (let i = 1; i <= 15; i++) d.push({ ...sample, fontScale: i })
  assert.equal(sent.length, 0, '防抖窗口内不应发送')

  await new Promise((r) => setTimeout(r, 40))
  assert.equal(sent.length, 1, '一拖 15 档只应产生 1 包')
  assert.equal(sent[0]?.fontScale, 15, '发的是最后一档')
})

test('防抖：窗口结束后再 push 会另起一包', async () => {
  const sent: number[] = []
  const d = createSettingsDebouncer<number>((p) => sent.push(p), 15)

  d.push(1)
  await new Promise((r) => setTimeout(r, 30))
  d.push(2)
  await new Promise((r) => setTimeout(r, 30))

  assert.deepEqual(sent, [1, 2])
})

test('flush：立即发出待发包并清空', () => {
  const sent: number[] = []
  const d = createSettingsDebouncer<number>((p) => sent.push(p), 500)

  d.push(7)
  assert.equal(d.pending(), true)
  d.flush()
  assert.deepEqual(sent, [7])
  assert.equal(d.pending(), false)

  // flush 之后定时器不该再补一发
  d.flush()
  assert.deepEqual(sent, [7])
})

test('cancel：丢弃待发包，不再发送', async () => {
  const sent: number[] = []
  const d = createSettingsDebouncer<number>((p) => sent.push(p), 15)

  d.push(9)
  d.cancel()
  await new Promise((r) => setTimeout(r, 30))

  assert.deepEqual(sent, [])
  assert.equal(d.pending(), false)
})

test('默认防抖窗口是 180ms', () => {
  assert.equal(SUBTITLE_SETTINGS_DEBOUNCE_MS, 180)
})
