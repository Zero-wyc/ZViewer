/**
 * 字幕渲染器的能力探测与分派规则（纯逻辑，可单测）。
 *
 * 背景见 docs/plan-libass-subtitles.md：ASS/SSA 默认交给 libass（JASSUB/wasm），
 * 原 HTML 渲染层退化为「兼容模式」。这里只回答两件事：
 *  1. 当前环境能不能跑 libass（缺什么）
 *  2. 这条字幕轨该用哪个渲染器
 *
 * 真正的 JASSUB 实例生命周期在 components/VideoPlayer/LibassSubtitleLayer.tsx。
 */

export type SubtitleRenderer = 'libass' | 'compat'

/** 渲染器偏好：本机设置，默认 libass（不支持时自动降级） */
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
  /** 缺失的能力标签（用于日志/设置页提示，不翻译） */
  missing: Array<keyof LibassSupportFlags>
}

/**
 * 按平台能力判定 libass 是否可用。
 *
 * 注意：WebGL 不是硬性要求（JASSUB 会退回 Canvas2D 渲染器），
 * 所以不放进判定；性能问题交给运行期降级处理。
 */
export function evaluateLibassSupport(
  flags: LibassSupportFlags
): LibassSupportResult {
  const missing: Array<keyof LibassSupportFlags> = []
  if (!flags.hasWasm) missing.push('hasWasm')
  if (!flags.hasWorker) missing.push('hasWorker')
  if (!flags.hasOffscreenCanvas) missing.push('hasOffscreenCanvas')
  return { supported: missing.length === 0, missing }
}

/** 从当前运行环境采集能力标记（不抛异常，SSR/测试环境也能调） */
export function detectLibassSupport(): LibassSupportResult {
  return evaluateLibassSupport({
    hasWasm: typeof WebAssembly === 'object' && WebAssembly !== null,
    hasWorker: typeof Worker === 'function',
    hasOffscreenCanvas: typeof OffscreenCanvas !== 'undefined',
  })
}

/** 分派所需的轨道信息（全部来自 SubtitleTrack + 渲染器偏好） */
export interface SubtitleRendererInput {
  preference: SubtitleRendererPreference
  /** detectLibassSupport().supported */
  supported: boolean
  /** PGS 位图轨：libass 只处理文本，位图必须走兼容层 */
  bitmap: boolean
  /** 是否带原始 ASS 脚本（libass 需要整脚本） */
  hasSource: boolean
  /** 脚本是否已定型；流式提取中途为 false，先用兼容层显示已解析部分 */
  sourceComplete: boolean
}

/**
 * 决定某条字幕轨用哪个渲染器。
 *
 * 优先级：兼容偏好 > 环境不支持 > 位图 > 无源文本 > 源文本未定型 > libass。
 * 任何一条不满足都退回兼容层——宁可降级，也不要让用户看到字幕消失。
 */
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
