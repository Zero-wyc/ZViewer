import {
  SUBTITLE_FONT_SCALE_DEFAULT,
  SUBTITLE_FONT_SCALE_MAX,
  SUBTITLE_FONT_SCALE_MIN,
  SUBTITLE_STYLE_REFERENCE_HEIGHT,
  clampFontScale,
  resolveSubtitleRenderMetrics,
} from '../render-metrics.ts'

const test = (
  globalThis as unknown as {
    process: {
      getBuiltinModule: (name: string) => {
        test: (name: string, fn: () => void) => void
      }
    }
  }
).process.getBuiltinModule('node:test').test

function nearly(actual: number, expected: number, message: string) {
  if (Math.abs(actual - expected) > 0.11)
    throw new Error(`${message}: expected ${expected}, got ${actual}`)
}

function equal(actual: unknown, expected: unknown, message: string) {
  if (actual !== expected)
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`
    )
}

// 同一份字幕（字号 6%）在任意画面高度下占画面比例应一致：
// 这正是 issue #54 抱怨的「手机上太大、平板上太小」。
test('字号占画面比例与设备尺寸无关', () => {
  for (const height of [180, 360, 720, 1080, 2160]) {
    const { fontSizePx } = resolveSubtitleRenderMetrics({
      fontScale: 6,
      pictureHeight: height,
    })
    nearly(fontSizePx / height, 0.06, `画面高 ${height} 的字号占比`)
  }
})

test('常见设备上的实际字号', () => {
  nearly(
    resolveSubtitleRenderMetrics({ fontScale: 6, pictureHeight: 200 })
      .fontSizePx,
    12,
    '竖屏手机（画面高 200）'
  )
  nearly(
    resolveSubtitleRenderMetrics({ fontScale: 6, pictureHeight: 720 })
      .fontSizePx,
    43.2,
    '平板 / 720p 窗口'
  )
  nearly(
    resolveSubtitleRenderMetrics({ fontScale: 6, pictureHeight: 900 })
      .fontSizePx,
    54,
    '桌面全屏'
  )
})

test('字号百分比夹到允许区间（兜住旧客户端的 px 值）', () => {
  equal(
    clampFontScale(SUBTITLE_FONT_SCALE_MIN - 1),
    SUBTITLE_FONT_SCALE_MIN,
    '过小字号'
  )
  equal(
    clampFontScale(SUBTITLE_FONT_SCALE_MAX + 8),
    SUBTITLE_FONT_SCALE_MAX,
    '旧客户端 px 值'
  )
  equal(clampFontScale(Number.NaN), SUBTITLE_FONT_SCALE_DEFAULT, '非法值')
  equal(
    resolveSubtitleRenderMetrics({ fontScale: 20, pictureHeight: 1000 })
      .fontSizePx,
    120,
    '旧 px 值按上限 12% 渲染'
  )
})

test('画面尺寸未知时退回 20px 且不缩放描边阴影', () => {
  const metrics = resolveSubtitleRenderMetrics({
    fontScale: 6,
    pictureHeight: 0,
    strokeWidth: 2,
    shadowBlur: 4,
  })
  equal(metrics.fontSizePx, 20, '兜底字号')
  equal(metrics.strokeWidthPx, 2, '描边原样')
  equal(metrics.shadowBlurPx, 4, '阴影原样')
})

test('描边/阴影按 720p 基准等比缩放', () => {
  const atReference = resolveSubtitleRenderMetrics({
    fontScale: 6,
    pictureHeight: SUBTITLE_STYLE_REFERENCE_HEIGHT,
    strokeWidth: 2,
    shadowBlur: 4,
  })
  equal(atReference.strokeWidthPx, 2, '基准高度描边不变')
  equal(atReference.shadowBlurPx, 4, '基准高度阴影不变')

  const small = resolveSubtitleRenderMetrics({
    fontScale: 6,
    pictureHeight: 360,
    strokeWidth: 2,
    shadowBlur: 4,
  })
  equal(small.strokeWidthPx, 1, '半高画面描边减半')
  equal(small.shadowBlurPx, 2, '半高画面阴影减半')

  const off = resolveSubtitleRenderMetrics({
    fontScale: 6,
    pictureHeight: 360,
    strokeWidth: 0,
    shadowBlur: 0,
  })
  equal(off.strokeWidthPx, 0, '关闭的描边保持 0')
  equal(off.shadowBlurPx, 0, '关闭的阴影保持 0')
})
