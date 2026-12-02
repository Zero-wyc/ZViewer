// 面部参数绑定：候选名 → 句柄 → 模型行程 → 参数值，纯计算便于单测
// 只按候选名找参数，不做语义推断；行程以模型为准，不硬编码量程

/** 面部驱动的槽位 → 候选 Cubism 参数名，按顺序取第一个存在的 */
export const FACE_PARAM_CANDIDATES = {
  /** 张嘴幅度 0~1 */
  mouth: ['ParamMouthOpenY', 'ParamMouthOpen', 'ParamMouthA'],
  /** 嘴形（笑/撇嘴）-1~1 */
  mouthForm: ['ParamMouthForm'],
  eyeL: ['ParamEyeLOpen'],
  eyeR: ['ParamEyeROpen'],
  browL: ['ParamBrowLY'],
  browR: ['ParamBrowRY'],
  /** 头部三轴旋转（度） */
  angleX: ['ParamAngleX'],
  angleY: ['ParamAngleY'],
  /** 滚转/歪头（度） */
  angleZ: ['ParamAngleZ'],
  /** 眼球 -1~1 */
  eyeBallX: ['ParamEyeBallX'],
  eyeBallY: ['ParamEyeBallY'],
} as const satisfies Record<string, readonly string[]>

export type FaceParamSlot = keyof typeof FACE_PARAM_CANDIDATES

/** 固定顺序遍历用，对象键顺序即声明顺序 */
export const FACE_PARAM_SLOTS = Object.keys(
  FACE_PARAM_CANDIDATES
) as FaceParamSlot[]

/** 参数在这只模型里的行程：最小值 / 默认值 / 最大值 */
export interface ParamRange {
  min: number
  def: number
  max: number
}

/** 一个绑定好的槽位；模型里没有这个参数时整槽为 null，写入跳过 */
export interface ParamBinding extends ParamRange {
  /** Cubism 参数 id 句柄（引擎内部是 CubismId，只当作不透明值传递） */
  id: unknown
  /** 开合量「1」对应的参数值；绑定期算好，写入时不再按槽位分支 */
  unitEnd: number
}

/** 各槽位的绑定结果，缺参数的槽为 null */
export type FaceParamBindings = Record<FaceParamSlot, ParamBinding | null>

/** 读不到模型行程时的标准回退范围（Cubism 常见取值） */
export const NOMINAL_RANGE: Record<FaceParamSlot, ParamRange> = {
  mouth: { min: 0, def: 0, max: 1 },
  mouthForm: { min: -1, def: 0, max: 1 },
  eyeL: { min: 0, def: 1, max: 1 },
  eyeR: { min: 0, def: 1, max: 1 },
  browL: { min: -1, def: 0, max: 1 },
  browR: { min: -1, def: 0, max: 1 },
  angleX: { min: -30, def: 0, max: 30 },
  angleY: { min: -30, def: 0, max: 30 },
  angleZ: { min: -30, def: 0, max: 30 },
  eyeBallX: { min: -1, def: 0, max: 1 },
  eyeBallY: { min: -1, def: 0, max: 1 },
}

/** 绑定期需要的最小能力，真实对象是引擎的 internalModel */
export interface ParamSource {
  getIdSafe(name: string): unknown
}

/** 读行程需要的最小能力，真实对象是引擎的 coreModel */
export interface ParamCore {
  getParameterIndex?(id: unknown): number
  getParameterMinimumValue?(index: number): number
  getParameterDefaultValue?(index: number): number
  getParameterMaximumValue?(index: number): number
}

/**
 * 开合量「1」落在默认值而非最大值的槽位。
 * 协议里 1 对眼睛表示正常睁开；真实模型的 max 是「瞪大」（如 Haru 的 0~2、默认 1）
 */
const UNIT_END_AT_DEFAULT = new Set<FaceParamSlot>(['eyeL', 'eyeR'])

/** 按候选名找一个参数并读出它的行程；一个都没有就是 null，整槽跳过 */
export function resolveFaceParam(
  im: ParamSource,
  core: ParamCore,
  slot: FaceParamSlot
): ParamBinding | null {
  for (const name of FACE_PARAM_CANDIDATES[slot]) {
    const id = im.getIdSafe(name)
    if (id === undefined || id === null) continue
    const range = readParamRange(core, id, slot)
    // 默认值等于下界时（如睁眼默认值为 0），按默认值映射会永远闭眼，退回 max
    const atDefault =
      UNIT_END_AT_DEFAULT.has(slot) && range.def > range.min ? range.def : null
    return { id, ...range, unitEnd: atDefault ?? range.max }
  }
  return null
}

/**
 * 读参数在模型里的真实行程；有符号量以默认值为原点，范围不对称时比取中点更准。
 * 不能解构这些方法再调：实现依赖 `this._model`，脱离 core 会拿到 undefined
 */
export function readParamRange(
  core: ParamCore,
  id: unknown,
  slot: FaceParamSlot
): ParamRange {
  const nominal = NOMINAL_RANGE[slot]
  if (
    typeof core.getParameterIndex !== 'function' ||
    typeof core.getParameterMinimumValue !== 'function' ||
    typeof core.getParameterDefaultValue !== 'function' ||
    typeof core.getParameterMaximumValue !== 'function'
  ) {
    return nominal
  }
  let index: number
  try {
    index = core.getParameterIndex(id)
  } catch {
    // 读不出来就按标准行程走，不影响其它槽位
    return nominal
  }
  if (!(index >= 0)) return nominal
  const min = finiteOr(core.getParameterMinimumValue(index), nominal.min)
  const def = finiteOr(core.getParameterDefaultValue(index), nominal.def)
  const max = finiteOr(core.getParameterMaximumValue(index), nominal.max)
  // min >= max 是坏数据，退回标准行程
  if (!(max > min)) return nominal
  return { min, def: clampRange(def, min, max), max }
}

/**
 * 0~1（开合程度）→ 参数行程。
 * 0 落 min，1 落 `unitEnd`（嘴是 max，眼是 def）
 */
export function unitToParam(binding: ParamBinding, value: number): number {
  const t = clampUnit(value)
  return binding.min + (binding.unitEnd - binding.min) * t
}

/** -1~1（有符号量）→ 参数行程，以默认值为原点向两侧分段铺开 */
export function signedToParam(binding: ParamBinding, value: number): number {
  const t = clampSignedUnit(value)
  const span = t >= 0 ? binding.max - binding.def : binding.def - binding.min
  return binding.def + span * t
}

/** 夹到 0~1；NaN 归 0，按闭合处理 */
export function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}

/** 夹到 -1~1；NaN 归 0，表示中性 */
export function clampSignedUnit(v: number): number {
  if (!Number.isFinite(v)) return 0
  if (v < -1) return -1
  if (v > 1) return 1
  return v
}

function clampRange(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  if (v < min) return min
  if (v > max) return max
  return v
}

function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback
}
