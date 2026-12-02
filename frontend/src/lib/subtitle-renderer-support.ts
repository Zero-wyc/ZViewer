/**
 * 字幕渲染器能力探测与分派（纯逻辑）：ASS/SSA 默认走 libass，HTML 层作兼容模式。
 * JASSUB 实例生命周期在 components/VideoPlayer/LibassSubtitleLayer.tsx
 */

export type SubtitleRenderer = 'libass' | 'compat'

/** 渲染器偏好，默认 libass */
export type SubtitleRendererPreference = SubtitleRenderer

/** 判定 libass 可用性所需的平台能力 */
export interface LibassSupportFlags {
  /** WebAssembly 可用 */
  hasWasm: boolean
  /** Worker 可用 */
  hasWorker: boolean
  /** OffscreenCanvas 可用（JASSUB 渲染线程必需；iOS 16.4 以下没有） */
  hasOffscreenCanvas: boolean
}

export interface LibassSupportResult {
  supported: boolean
  /** 缺失能力标签（日志/设置页提示，不翻译） */
  missing: Array<keyof LibassSupportFlags>
}

/** libass 可用性判定：WebGL 非必需（JASSUB 可退回 Canvas2D），不纳入判定 */
export function evaluateLibassSupport(
  flags: LibassSupportFlags
): LibassSupportResult {
  const missing: Array<keyof LibassSupportFlags> = []
  if (!flags.hasWasm) missing.push('hasWasm')
  if (!flags.hasWorker) missing.push('hasWorker')
  if (!flags.hasOffscreenCanvas) missing.push('hasOffscreenCanvas')
  return { supported: missing.length === 0, missing }
}

/** 采集当前环境能力标记，SSR/测试下不抛异常 */
export function detectLibassSupport(): LibassSupportResult {
  return evaluateLibassSupport({
    hasWasm: typeof WebAssembly === 'object' && WebAssembly !== null,
    hasWorker: typeof Worker === 'function',
    hasOffscreenCanvas: typeof OffscreenCanvas !== 'undefined',
  })
}

/** 渲染器分派所需的轨道信息 */
export interface SubtitleRendererInput {
  preference: SubtitleRendererPreference
  /** 环境是否支持 libass */
  supported: boolean
  /** PGS 位图轨，libass 只处理文本 */
  bitmap: boolean
  /** 是否带原始 ASS 脚本（libass 需要整脚本） */
  hasSource: boolean
  /** 脚本是否定型；流式提取中为 false */
  sourceComplete: boolean
}

/** 渲染器分派：任一条件不满足都退回兼容层，优先保证字幕可见 */
export function resolveSubtitleRenderer(
  input: SubtitleRendererInput
): SubtitleRenderer {
  if (input.preference !== 'libass') return 'compat'
  if (!input.supported) return 'compat'
  if (input.bitmap) return 'compat'
  if (!input.hasSource) return 'compat'
  if (!input.sourceComplete) return 'compat'
  return 'libass'
}
