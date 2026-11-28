import {
  detectLibassSupport,
  evaluateLibassSupport,
  resolveSubtitleRenderer,
  type SubtitleRendererInput,
} from '../subtitle-renderer-support.ts'

const test = (
  globalThis as unknown as {
    process: {
      getBuiltinModule: (name: string) => {
        test: (name: string, fn: () => void) => void
      }
    }
  }
).process.getBuiltinModule('node:test').test

function equal(actual: unknown, expected: unknown, message: string) {
  if (actual !== expected)
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`
    )
}

const base: SubtitleRendererInput = {
  preference: 'libass',
  supported: true,
  bitmap: false,
  hasSource: true,
  sourceComplete: true,
}

test('三项能力齐全才判定支持 libass', () => {
  const ok = evaluateLibassSupport({
    hasWasm: true,
    hasWorker: true,
    hasOffscreenCanvas: true,
  })
  equal(ok.supported, true, '全部具备')
  equal(ok.missing.length, 0, '无缺失')

  const missingOffscreen = evaluateLibassSupport({
    hasWasm: true,
    hasWorker: true,
    hasOffscreenCanvas: false,
  })
  equal(missingOffscreen.supported, false, '缺 OffscreenCanvas')
  equal(missingOffscreen.missing.join(','), 'hasOffscreenCanvas', '缺失项')
})

test('node 环境探测：没有 OffscreenCanvas，应判定不支持', () => {
  const result = detectLibassSupport()
  equal(result.supported, false, 'node 下不支持')
  if (!result.missing.includes('hasOffscreenCanvas'))
    throw new Error('应报告缺少 OffscreenCanvas')
})

test('默认走 libass', () => {
  equal(resolveSubtitleRenderer(base), 'libass', '全满足')
})

test('兼容偏好优先于一切', () => {
  equal(
    resolveSubtitleRenderer({ ...base, preference: 'compat' }),
    'compat',
    '用户显式选择兼容模式'
  )
})

test('环境不支持时降级', () => {
  equal(
    resolveSubtitleRenderer({ ...base, supported: false }),
    'compat',
    '能力不足'
  )
})

test('PGS 位图轨恒走兼容层', () => {
  equal(resolveSubtitleRenderer({ ...base, bitmap: true }), 'compat', '位图轨')
})

test('没有 ASS 源文本时走兼容层（SRT/VTT/旧轨道）', () => {
  equal(
    resolveSubtitleRenderer({ ...base, hasSource: false }),
    'compat',
    '无源文本'
  )
})

test('流式提取未定型时先用兼容层，定型后切 libass', () => {
  equal(
    resolveSubtitleRenderer({ ...base, sourceComplete: false }),
    'compat',
    '未定型'
  )
  equal(
    resolveSubtitleRenderer({ ...base, sourceComplete: true }),
    'libass',
    '定型后'
  )
})
