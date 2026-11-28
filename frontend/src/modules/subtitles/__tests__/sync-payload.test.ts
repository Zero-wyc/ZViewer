import {
  buildSettingsPayload,
  createSettingsDebouncer,
  SUBTITLE_SETTINGS_DEBOUNCE_MS,
} from '../sync-payload.ts'

// tsconfig 只带 vite/client 类型（没有 @types/node），所以沿用同目录其它测试的做法：
// 运行时从 process.getBuiltinModule 取 node:test，不写 `import from 'node:test'`。
const test = (
  globalThis as unknown as {
    process: {
      getBuiltinModule: (name: string) => {
        test: (name: string, fn: () => void | Promise<void>) => void
      }
    }
  }
).process.getBuiltinModule('node:test').test

function equal(actual: unknown, expected: unknown, message = '') {
  if (actual !== expected) {
    throw new Error(
      `${message}\n  期望: ${String(expected)}\n  实际: ${String(actual)}`
    )
  }
}

function deepEqual(actual: unknown, expected: unknown, message = '') {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${message}\n  期望: ${b}\n  实际: ${a}`)
}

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
  // 故意塞进一个 tracks 字段：`{...state}` 展开会把它带出去，这是拆分失效的典型形态
  const withTracks = { ...sample, tracks: [{ cues: [{ text: 'x' }] }] } as never
  const payload = buildSettingsPayload(withTracks) as unknown as Record<
    string,
    unknown
  >

  equal('tracks' in payload, false, '设置包里不应出现 tracks')
  deepEqual(Object.keys(payload).sort(), Object.keys(sample).sort(), '字段集合')
  deepEqual(payload, sample, '字段值')
})

test('设置包字段值与输入一致（不做转换/夹取）', () => {
  const payload = buildSettingsPayload(sample)
  equal(payload.fontScale, 6.5)
  equal(payload.offset, -1.2)
  equal(payload.shiftY, -4)
  equal(payload.fontFamily, 'Noto Sans SC')
})

test('防抖：窗口内多次 push 只发最后一档', async () => {
  const sent: number[] = []
  const d = createSettingsDebouncer<typeof sample>(
    (p) => sent.push(p.fontScale),
    20
  )

  for (let i = 1; i <= 15; i++) d.push({ ...sample, fontScale: i })
  equal(sent.length, 0, '防抖窗口内不应发送')

  await new Promise((r) => setTimeout(r, 40))
  equal(sent.length, 1, '一拖 15 档只应产生 1 包')
  equal(sent[0], 15, '发的是最后一档')
})

test('防抖：窗口结束后再 push 会另起一包', async () => {
  const sent: number[] = []
  const d = createSettingsDebouncer<number>((p) => sent.push(p), 15)

  d.push(1)
  await new Promise((r) => setTimeout(r, 30))
  d.push(2)
  await new Promise((r) => setTimeout(r, 30))

  deepEqual(sent, [1, 2])
})

test('flush：立即发出待发包并清空', () => {
  const sent: number[] = []
  const d = createSettingsDebouncer<number>((p) => sent.push(p), 500)

  d.push(7)
  equal(d.pending(), true, 'push 后应有待发包')
  d.flush()
  deepEqual(sent, [7])
  equal(d.pending(), false, 'flush 后不应再有待发包')

  // flush 之后定时器不该再补一发
  d.flush()
  deepEqual(sent, [7])
})

test('cancel：丢弃待发包，不再发送', async () => {
  const sent: number[] = []
  const d = createSettingsDebouncer<number>((p) => sent.push(p), 15)

  d.push(9)
  d.cancel()
  await new Promise((r) => setTimeout(r, 30))

  deepEqual(sent, [])
  equal(d.pending(), false)
})

test('默认防抖窗口是 180ms', () => {
  equal(SUBTITLE_SETTINGS_DEBOUNCE_MS, 180)
})
