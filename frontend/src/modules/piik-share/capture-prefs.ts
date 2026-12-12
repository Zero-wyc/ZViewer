/**
 * 桌面壳内「捕获设置」的偏好：画面来源、声音来源与采集参数。
 *
 * 这些字段直接进壳的请求（Go 侧按同一套名字解析，见 源码/desktop/ui/screen-share.js），
 * 页面只负责记住用户的选择。读出来是非法值时一律回落默认——壳读不懂参数时
 * 会退回去弹它自己的确认框，那正是这次要去掉的东西。
 */

/** 画面来源：整个屏幕（虚拟桌面）/ 指定显示器 / 指定窗口。 */
export type CaptureVideoSource = 'screen' | 'monitor' | 'window'

/** 声音来源，五个值与壳的枚举一一对应。 */
export type CaptureAudioMode =
  'exclude-self' | 'process' | 'exclude-process' | 'system' | 'none'

/** 窗口抓取方式：BitBlt（老的 PrintWindow 路子）/ Windows Graphics Capture / 自动。 */
export type CaptureMethod = 'bitblt' | 'wgc' | 'auto'

/**
 * 发布编码器。
 *
 * H.264、VP8 与 AV1：自建 SFU 按 codec 选 payloader，别的会被 `media`
 * 校验拒收（见 encoder-choice.ts）。auto 表示「优先硬件 H.264」；
 * AV1 只做手动档——服务端每条发布只转发一路编码，选了它要求所有观众都能解。
 */
export type CaptureEncoder = 'auto' | 'h264' | 'av1' | 'vp8'

export interface CaptureVideoPrefs {
  source: CaptureVideoSource
  /** screen 恒为空串；monitor 是显示器序号；window 是壳给的窗口 id（hwnd 十六进制）。 */
  target: string
  /** 只对「指定窗口」有意义；默认 BitBlt，兼容性最好。 */
  method: CaptureMethod
  /** 发布编码器；老存档没有这一项时落回 auto。 */
  encoder: CaptureEncoder
}

export interface CaptureAudioPrefs {
  mode: CaptureAudioMode
  /** 兼容老数据：等于 pids[0]。壳现在两种进程模式都认 pids。 */
  pid: number
  /** 当前模式的选择（线格式）：等于 processPids 或 excludePids 里对应那一份。 */
  pids: number[]
  /** 「仅指定进程」自己的选择，与排除列表互不影响。 */
  processPids: number[]
  /** 「排除指定进程」自己的选择，与指定列表互不影响。 */
  excludePids: number[]
  /**
   * 选择的「程序」键：exe 全路径小写（老数据是 exe 文件名）。这才是持久化的
   * 真源：pid 会随进程重启变化，只存 pid 的列表过一会儿就指向不存在的进程
   * （排除会静默失效）。
   */
  processNames: string[]
  excludeNames: string[]
}

export interface CapturePrefs {
  video: CaptureVideoPrefs
  audio: CaptureAudioPrefs
}

/** 画面请求里的 params 部分。 */
export interface CaptureVideoParams {
  kind: CaptureVideoSource
  target: string
}

/** 画面请求里的采集参数。 */
export interface CaptureOptions {
  fps: number
  maxWidth: number
  quality: number
  /** 窗口抓取方式，壳收到后原样交给 screencap。 */
  method: CaptureMethod
}

/** 声音请求里的 params 部分。 */
export interface CaptureAudioParams {
  mode: CaptureAudioMode
  pid: number
  /** 进程多选结果；壳按 pid 逐个采集。 */
  pids: number[]
  /** 按程序记住的选择（exe 全路径）：壳在开始时换成当前 pid（进程重启后 pid 会变）。 */
  names: string[]
}

/** localStorage 的键：刷新、重开房间都读它。 */
export const CAPTURE_PREFS_STORAGE_KEY = 'zv.capture.prefs.v1'

/**
 * 抓帧侧只用一档高 JPEG 质量：画面再经 WebRTC 编码一次，容器这一道保持近无损，
 * 免得两次有损叠加把细节磨掉（质量 85 在 1080p 约 150KB/帧）。
 */
export const NATIVE_CAPTURE_QUALITY = 85

/** 不缩放时的宽度上限：壳的取值范围是 320..3840，这里给顶格即「跟随源」。 */
export const NATIVE_CAPTURE_MAX_WIDTH = 3840

export const CAPTURE_VIDEO_SOURCES: readonly CaptureVideoSource[] = [
  'screen',
  'monitor',
  'window',
]

export const CAPTURE_AUDIO_MODES: readonly CaptureAudioMode[] = [
  'exclude-self',
  'process',
  'exclude-process',
  'system',
  'none',
]

/** 文案用中文原文，交给 t() 翻译（与仓库其它地方一致）。 */
export const CAPTURE_VIDEO_SOURCE_LABELS: Record<CaptureVideoSource, string> = {
  screen: '整个屏幕',
  monitor: '指定显示器',
  window: '指定窗口',
}

export const CAPTURE_METHODS: readonly CaptureMethod[] = [
  'bitblt',
  'wgc',
  'auto',
]

export const CAPTURE_METHOD_LABELS: Record<CaptureMethod, string> = {
  bitblt: 'BitBlt（兼容模式）',
  wgc: 'Windows Graphics Capture',
  auto: '自动选择',
}

/** 每种抓取方式下面那行小字：说清什么时候该换。 */
export const CAPTURE_METHOD_HINTS: Record<CaptureMethod, string> = {
  bitblt: '兼容性最好；Chrome、网易云这类窗口可能抓到黑屏',
  wgc: '能抓到上面那种窗口，需要 Windows 10 1809 及以上',
  auto: '先试 Windows Graphics Capture，抓不到再回退 BitBlt',
}

export const CAPTURE_ENCODERS: readonly CaptureEncoder[] = [
  'auto',
  'h264',
  'av1',
  'vp8',
]

export const CAPTURE_ENCODER_LABELS: Record<CaptureEncoder, string> = {
  auto: '自动（优先硬件）',
  h264: 'H.264',
  av1: 'AV1（省带宽，观众需支持）',
  vp8: 'VP8（兼容性最好）',
}

/** 每种编码器下面那行小字：说清什么情况下该手动换。 */
export const CAPTURE_ENCODER_HINTS: Record<CaptureEncoder, string> = {
  auto: '有硬件编码器就用硬件 H.264；没有则用软件 H.264，比 VP8 省 CPU',
  h264: '画质与 CPU 占用都更稳；个别老设备对 H.264 支持不完整',
  av1: '同码率下更清晰、省带宽；编码更吃 CPU，且所有观众都得能解 AV1，否则会黑屏',
  vp8: '所有浏览器都支持；同码率下比 H.264 糊一点、更吃 CPU',
}

export const CAPTURE_AUDIO_MODE_LABELS: Record<CaptureAudioMode, string> = {
  'exclude-self': '排除桌面壳及子进程',
  process: '仅指定进程及子进程',
  'exclude-process': '排除指定进程及子进程',
  system: '系统播放音频',
  none: '不共享声音',
}

export const DEFAULT_CAPTURE_PREFS: CapturePrefs = {
  video: { source: 'screen', target: '', method: 'bitblt', encoder: 'auto' },
  audio: {
    mode: 'exclude-self',
    pid: 0,
    pids: [],
    processPids: [],
    excludePids: [],
    processNames: [],
    excludeNames: [],
  },
}

/** 这两种模式必须带目标进程，壳才会接受。 */
export function audioModeNeedsPid(mode: CaptureAudioMode): boolean {
  return mode === 'process' || mode === 'exclude-process'
}

/**
 * 一次最多带多少个 pid：这只是防御性的线格式上限，不是用户能感觉到的配额。
 * 一个程序往往占七八个进程（浏览器、Electron），按 pid 限 24 个会让
 * 「勾两个程序」直接吃满配额、后面的勾不动——选择上限按程序算，
 * 见 CAPTURE_AUDIO_MAX_PROGRAMS。
 */
export const CAPTURE_AUDIO_MAX_PIDS = 256

/** 一次最多勾几个程序：再多就没法在一个框里看清了。 */
export const CAPTURE_AUDIO_MAX_PROGRAMS = 8

/** 进程 pid 列表归一：去重、只留正整数、升序、截断到安全上限。 */
export function normalizePidList(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const pids = new Set<number>()
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0)
      continue
    pids.add(item)
  }
  return [...pids].sort((a, b) => a - b).slice(0, CAPTURE_AUDIO_MAX_PIDS)
}

/** 程序键列表归一：去空、按大小写不敏感去重、保留原写法、截断到上限。 */
export function normalizeNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(name)
    if (names.length >= CAPTURE_AUDIO_MAX_PROGRAMS) break
  }
  return names
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function pickString<T extends string>(
  options: readonly T[],
  value: unknown
): T | null {
  if (typeof value !== 'string') return null
  return options.find((option) => option === value) ?? null
}

function normalizeVideo(value: unknown): CaptureVideoPrefs {
  const raw = isRecord(value) ? value : {}
  const source =
    pickString(CAPTURE_VIDEO_SOURCES, raw.source) ??
    DEFAULT_CAPTURE_PREFS.video.source
  // 抓取方式是后加的字段：老存档没有它就落回 BitBlt（与改造前行为一致）。
  const method =
    pickString(CAPTURE_METHODS, raw.method) ??
    DEFAULT_CAPTURE_PREFS.video.method
  // 编码器也是后加的字段：老存档没有它就落回「自动」。
  const encoder =
    pickString(CAPTURE_ENCODERS, raw.encoder) ??
    DEFAULT_CAPTURE_PREFS.video.encoder
  // 整个屏幕没有 target：壳对这种来源只接受空串。
  if (source === 'screen') return { source, target: '', method, encoder }
  const target = typeof raw.target === 'string' ? raw.target.trim() : ''
  // 指定显示器/窗口却没有目标：退回默认（整个屏幕），避免壳收到非法参数。
  return target
    ? { source, target, method, encoder }
    : { ...DEFAULT_CAPTURE_PREFS.video }
}

function normalizeAudio(value: unknown): CaptureAudioPrefs {
  const raw = isRecord(value) ? value : {}
  const mode =
    pickString(CAPTURE_AUDIO_MODES, raw.mode) ??
    DEFAULT_CAPTURE_PREFS.audio.mode
  // 两种进程模式各存一份：勾过的排除列表不会跑进「仅指定」，
  // 反过来也一样。老数据只有 pids/pid，按当前模式填进对应的那一份。
  const active = normalizePidList(raw.pids)
  const legacy =
    typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0
      ? raw.pid
      : 0
  const storedProcess = normalizePidList(raw.processPids)
  const storedExclude = normalizePidList(raw.excludePids)
  const processPids =
    storedProcess.length > 0
      ? storedProcess
      : mode === 'process'
        ? active.length
          ? active
          : legacy
            ? [legacy]
            : []
        : []
  const excludePids =
    storedExclude.length > 0
      ? storedExclude
      : mode === 'exclude-process'
        ? active.length
          ? active
          : legacy
            ? [legacy]
            : []
        : []
  const processNames = normalizeNameList(raw.processNames)
  const excludeNames = normalizeNameList(raw.excludeNames)
  if (mode !== 'process' && mode !== 'exclude-process') {
    return {
      mode,
      pid: 0,
      pids: [],
      processPids,
      excludePids,
      processNames,
      excludeNames,
    }
  }
  const pids = mode === 'process' ? processPids : excludePids
  const names = mode === 'process' ? processNames : excludeNames
  // 程序名才是真源：只要记住了程序，pid 可以等开始共享时再解析。
  if (!pids.length && !names.length) {
    // 选了进程模式却什么都没选等于半个选择：宁可回到默认，也不要发给壳。
    return {
      ...DEFAULT_CAPTURE_PREFS.audio,
      processPids,
      excludePids,
      processNames,
      excludeNames,
    }
  }
  return {
    mode,
    pid: pids[0] ?? 0,
    pids,
    processPids,
    excludePids,
    processNames,
    excludeNames,
  }
}

/** 把任意来源的数据（localStorage、对话框草稿）收成一份合法偏好。 */
export function normalizeCapturePrefs(raw: unknown): CapturePrefs {
  const base = isRecord(raw) ? raw : {}
  return {
    video: normalizeVideo(base.video),
    audio: normalizeAudio(base.audio),
  }
}

/** 读偏好；没存过、存坏了、读不了都返回默认值。 */
export function loadCapturePrefs(): CapturePrefs {
  try {
    const stored = window.localStorage.getItem(CAPTURE_PREFS_STORAGE_KEY)
    if (!stored) return normalizeCapturePrefs(null)
    const parsed: unknown = JSON.parse(stored)
    return normalizeCapturePrefs(parsed)
  } catch {
    return normalizeCapturePrefs(null)
  }
}

/** 存偏好；隐私模式下写不进去就算了，本次会话里仍然生效。返回收好的那份。 */
export function saveCapturePrefs(prefs: CapturePrefs): CapturePrefs {
  const normalized = normalizeCapturePrefs(prefs)
  try {
    window.localStorage.setItem(
      CAPTURE_PREFS_STORAGE_KEY,
      JSON.stringify(normalized)
    )
  } catch {
    // 写满或被禁用：只是记不住，不影响这次共享
  }
  return normalized
}

/** 画面请求的 params：screen 强制空 target，其余原样带给壳。 */
export function captureVideoParams(prefs: CapturePrefs): CaptureVideoParams {
  const { source, target } = prefs.video
  return { kind: source, target: source === 'screen' ? '' : target }
}

/** 房间页画质档位里跟采集有关的两项。 */
export interface CaptureProfileLike {
  resolution: { width: number; height: number } | null
  maxFramerate: number
}

/**
 * 把画质档位直接翻成壳的采集参数：档位就是唯一的真源。
 *
 * 档位里选 1080p·60fps，壳就按 1920 宽、60fps 抓，不会再因为另外一处设置
 * 被降成 720p 或被放大回 1080p（放大只会更糊，还多一次缩放）。
 */
export function captureOptionsForProfile(
  profile: CaptureProfileLike,
  method: CaptureMethod = 'bitblt'
): CaptureOptions {
  const fps = Math.round(profile.maxFramerate)
  return {
    fps: fps >= 1 && fps <= 60 ? fps : 30,
    maxWidth: profile.resolution?.width ?? NATIVE_CAPTURE_MAX_WIDTH,
    quality: NATIVE_CAPTURE_QUALITY,
    method,
  }
}

/**
 * 声音请求的 params；两种进程模式带完整 pids + 程序名，其余模式把 pid 归零。
 *
 * names 和 pids 一起发：pid 是「现在这批进程」，names 让壳在 pid 过期
 * （程序重启过）时还能按名字找回目标。
 */
export function captureAudioParams(prefs: CapturePrefs): CaptureAudioParams {
  const {
    mode,
    pid,
    pids,
    processPids,
    excludePids,
    processNames,
    excludeNames,
  } = prefs.audio
  if (mode === 'process' || mode === 'exclude-process') {
    const source = mode === 'process' ? processPids : excludePids
    const list = normalizePidList(
      source.length ? source : pids.length ? pids : [pid]
    )
    const names = mode === 'process' ? processNames : excludeNames
    return { mode, pid: list[0] ?? 0, pids: list, names }
  }
  return { mode, pid: 0, pids: [], names: [] }
}

/** 当前选择的摘要（页面顶部那一行用），文案是中文原文，调用方负责 t()。 */
export function capturePrefsSummary(prefs: CapturePrefs): {
  video: string
  audio: string
} {
  return {
    video: CAPTURE_VIDEO_SOURCE_LABELS[prefs.video.source],
    audio: CAPTURE_AUDIO_MODE_LABELS[prefs.audio.mode],
  }
}
