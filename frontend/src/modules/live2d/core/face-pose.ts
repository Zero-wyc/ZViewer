// 人脸关键点 → 注视方向与头部姿态，只做几何换算；
// 输入是相对画面的归一化坐标（0~1），不依赖 MediaPipe 类型

export interface FaceLandmark {
  x: number
  y: number
}

/** MediaPipe FaceMesh 的关键点下标（468 点模型 + 10 点虹膜，官方固定值）。 */
export const FACE_LANDMARK = {
  /** 图像左侧的外眼角（被拍者的右眼） */
  EYE_LEFT_IN_IMAGE: 33,
  /** 图像右侧的外眼角（被拍者的左眼） */
  EYE_RIGHT_IN_IMAGE: 263,
  /** 图像左侧的内眼角 */
  EYE_LEFT_INNER: 133,
  /** 图像右侧的内眼角 */
  EYE_RIGHT_INNER: 362,
  /** 图像左侧眼睛的上/下眼睑（虹膜垂直比例用） */
  EYE_LEFT_UPPER: 159,
  EYE_LEFT_LOWER: 145,
  /** 图像右侧眼睛的上/下眼睑 */
  EYE_RIGHT_UPPER: 386,
  EYE_RIGHT_LOWER: 374,
  /** 虹膜中心，仅 478 点模型有；468 点模型取到 undefined 时整条眼球通路关闭 */
  IRIS_LEFT: 468,
  IRIS_RIGHT: 473,
  /** 鼻尖 */
  NOSE_TIP: 1,
  /** 下巴尖（预览绘制与俯仰备用） */
  CHIN: 152,
  /** 眉间（预览绘制用） */
  GLABELLA: 9,
} as const

/** 预览窗要描的关键点轮廓（FaceMesh 468 点里的固定下标） */
export const FACE_OUTLINE = {
  /** 脸轮廓（从右耳根绕到左耳根） */
  FACE: [
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379,
    378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127,
    162, 21, 54, 103, 67, 109,
  ],
  EYE_LEFT: [33, 7, 163, 144, 145, 153, 154, 155, 133, 33],
  EYE_RIGHT: [263, 249, 390, 373, 374, 380, 381, 382, 362, 263],
  /** 眉毛：监视窗骨架模式里，挑眉/皱眉就靠这两条线看 */
  BROW_LEFT: [70, 63, 105, 66, 107, 55, 65, 52, 53, 46, 70],
  BROW_RIGHT: [336, 296, 334, 293, 300, 285, 295, 282, 283, 276, 336],
  /** 嘴唇外圈 */
  MOUTH: [
    61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0,
    37, 39, 40, 185, 61,
  ],
} as const

export interface FaceMetrics {
  /** 鼻尖相对两眼中点的水平偏移，处以眼距归一化。正值=鼻尖偏向图像右侧 */
  yaw: number
  /** 鼻尖相对两眼中点的垂直偏移，处以眼距归一化。正值=鼻尖偏下（低头） */
  vert: number
  /** 眼距（归一化坐标），用来判断人脸是否够大、够正 */
  scale: number
}

/** 从关键点算 yaw / vert；人脸太小或侧脸时比例为噪声，返回 null */
export function faceMetrics(
  landmarks: readonly FaceLandmark[]
): FaceMetrics | null {
  const a = landmarks[FACE_LANDMARK.EYE_LEFT_IN_IMAGE]
  const b = landmarks[FACE_LANDMARK.EYE_RIGHT_IN_IMAGE]
  const nose = landmarks[FACE_LANDMARK.NOSE_TIP]
  if (!a || !b || !nose) return null
  if (![a.x, a.y, b.x, b.y, nose.x, nose.y].every(Number.isFinite)) return null

  const eyeDist = Math.abs(b.x - a.x)
  // 眼距小于画面宽度 2% 时人离得太远，比例不可信
  if (eyeDist < 0.02) return null

  const eyeMidX = (a.x + b.x) / 2
  const eyeMidY = (a.y + b.y) / 2
  return {
    yaw: (nose.x - eyeMidX) / eyeDist,
    vert: (nose.y - eyeMidY) / eyeDist,
    scale: eyeDist,
  }
}

/** yaw 一个单位对应的屏宽：转头 ±0.3 大致到头像左右边缘 */
const YAW_GAIN = 1.15
/** 垂直方向幅度小，放大倍数更大 */
const VERT_GAIN = 2.6

/**
 * 把 metrics 映射成 0~1 的注视点。
 * neutral 是启动后标定的正对镜头基线，不减基线会因脸型与坐姿差异偏到一侧
 */
export function gazeFromMetrics(
  metrics: FaceMetrics,
  neutral: FaceMetrics | null
): { x: number; y: number } {
  const baseYaw = neutral?.yaw ?? 0
  const baseVert = neutral?.vert ?? 0
  return {
    x: clamp01(0.5 + (metrics.yaw - baseYaw) * YAW_GAIN),
    y: clamp01(0.5 + (metrics.vert - baseVert) * VERT_GAIN),
  }
}

/**
 * MediaPipe FaceLandmarker 的 blendshape 名字（ARKit 52 组中用得到的）。
 * 这是检测输出的类别名，不是 Live2D 参数名；两者的映射在 renderer 里
 */
export const FACE_BLEND_NAME = {
  JAW_OPEN: 'jawOpen',
  EYE_BLINK_LEFT: 'eyeBlinkLeft',
  EYE_BLINK_RIGHT: 'eyeBlinkRight',
  MOUTH_SMILE_LEFT: 'mouthSmileLeft',
  MOUTH_SMILE_RIGHT: 'mouthSmileRight',
  MOUTH_FROWN_LEFT: 'mouthFrownLeft',
  MOUTH_FROWN_RIGHT: 'mouthFrownRight',
  BROW_INNER_UP: 'browInnerUp',
  BROW_OUTER_UP_LEFT: 'browOuterUpLeft',
  BROW_OUTER_UP_RIGHT: 'browOuterUpRight',
  BROW_DOWN_LEFT: 'browDownLeft',
  BROW_DOWN_RIGHT: 'browDownRight',
} as const

/** 驱动模型的一组面部姿态，全部归一化到 0~1。 */
export interface FaceBlend {
  /** 张嘴幅度：0 = 闭着，1 = 张到最大 */
  mouth: number
  /** 睁眼程度：0 = 闭眼，1 = 全睁（左右眼的平均值，给只认单通道的老协议用） */
  eyes: number
  /** 左右眼各自的睁眼程度；平均值会把 wink 磨成半闭，独立值走扩展姿态数组 */
  eyeLeft: number
  eyeRight: number
}

/** jawOpen 闭嘴时的底噪约 0.02~0.1 */
const MOUTH_DEADZONE = 0.08
/** jawOpen 到 0.58 算张到最大，再大表情变形 */
const MOUTH_SPAN = 0.5

/**
 * 从 blendshape 分数算嘴型/睁眼程度；一项都没取到返回 null，调用方整帧跳过。
 * `eyes` 保留平均值作为兼容口径，另外单独给出左右眼供渲染器处理 wink
 */
export function faceBlendFromScores(
  scores: Record<string, number | undefined>
): FaceBlend | null {
  const jaw = scores[FACE_BLEND_NAME.JAW_OPEN]
  const blinkL = scores[FACE_BLEND_NAME.EYE_BLINK_LEFT]
  const blinkR = scores[FACE_BLEND_NAME.EYE_BLINK_RIGHT]
  if (jaw === undefined && blinkL === undefined && blinkR === undefined) {
    return null
  }
  const eyeLeft = 1 - (clampScore(blinkL) ?? 0)
  const eyeRight = 1 - (clampScore(blinkR) ?? 0)
  return {
    mouth: clamp01(((clampScore(jaw) ?? 0) - MOUTH_DEADZONE) / MOUTH_SPAN),
    eyes: clamp01((eyeLeft + eyeRight) / 2),
    eyeLeft: clamp01(eyeLeft),
    eyeRight: clamp01(eyeRight),
  }
}

function clampScore(v: number | undefined): number | undefined {
  if (v === undefined || !Number.isFinite(v)) return undefined
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}

/** 偏航超过约 18° 开始补偿，超过约 36° 完全补偿；正脸时插值会抹掉真 wink */
export const BLINK_OCCLUDE_START = 0.45
export const BLINK_OCCLUDE_FULL = 0.9

/**
 * 侧脸时把远侧眼的睁眼程度往近侧眼拉：偏航越大，远侧眼越容易被鼻梁遮挡而误判为闭眼。
 * 只在远侧比近侧更闭时补偿，避免抹掉真 wink；近侧闭眼时远侧跟随，符合双侧眨眼。
 * @param blend 原始（未平滑）表情
 * @param yaw 归一化偏航 -1~1，正值表示脸朝图像右侧
 */
export function stabilizeBlinkByYaw(blend: FaceBlend, yaw: number): FaceBlend {
  const weight = occlusionWeight(yaw)
  if (weight <= 0) return blend
  // 脸朝图像右时图像左侧的眼离镜头更远；图像左右与协议里的 eyeLeft/eyeRight 镜像
  const faceTowardRight = yaw > 0
  const near = faceTowardRight ? blend.eyeLeft : blend.eyeRight
  const far = faceTowardRight ? blend.eyeRight : blend.eyeLeft
  if (far >= near) return blend
  const fixed = far + (near - far) * weight
  const eyeLeft = faceTowardRight ? near : fixed
  const eyeRight = faceTowardRight ? fixed : near
  return {
    mouth: blend.mouth,
    // 平均值走协议里的 `e` 通道，需跟随独立值更新
    eyes: clamp01((eyeLeft + eyeRight) / 2),
    eyeLeft: clamp01(eyeLeft),
    eyeRight: clamp01(eyeRight),
  }
}

/** 偏航 → 补偿权重：0 为正脸不动，1 为完全跟随近侧眼 */
function occlusionWeight(yaw: number): number {
  const mag = Math.abs(yaw)
  if (!Number.isFinite(mag)) return 0
  if (mag <= BLINK_OCCLUDE_START) return 0
  if (mag >= BLINK_OCCLUDE_FULL) return 1
  return (
    (mag - BLINK_OCCLUDE_START) / (BLINK_OCCLUDE_FULL - BLINK_OCCLUDE_START)
  )
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0.5
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}

/** 两眼连线倾角上限约 35°；超过按满值处理，挡住检测器在遮挡时的离谱角度 */
const MAX_ROLL_RAD = 0.61

/**
 * 从两眼外眼角连线算歪头角：-1 向左倒，1 向右倒，0 为端正。
 * 图像 y 向下，atan2 正值表示右侧更低，即被拍者向左歪头；符号在 renderer 里反转
 */
export function headRollFromLandmarks(
  landmarks: readonly FaceLandmark[]
): number | null {
  const a = landmarks[FACE_LANDMARK.EYE_LEFT_IN_IMAGE]
  const b = landmarks[FACE_LANDMARK.EYE_RIGHT_IN_IMAGE]
  if (!a || !b) return null
  if (![a.x, a.y, b.x, b.y].every(Number.isFinite)) return null
  // 两点重合时角度无意义
  if (Math.abs(b.x - a.x) < 1e-6 && Math.abs(b.y - a.y) < 1e-6) return null
  const rad = Math.atan2(b.y - a.y, b.x - a.x)
  return clampSigned(rad / MAX_ROLL_RAD)
}

/**
 * 嘴形与眉毛，各自 -1~1。
 * 与 FaceBlend 分开：这里写 ParamMouthForm / ParamBrowLY/RY，0 是中位而非闭合
 */
export interface FaceExtras {
  /** 嘴形：-1 撇嘴、0 中性、1 笑 */
  form: number
  /** 眉毛：-1 皱眉、0 中性、1 挑眉 */
  brow: number
}

/** 表情分数的底噪，低于它视为中性 */
const EXPRESSION_DEADZONE = 0.12
/** 分数约 0.5 即可做满表情，检测器很少给出 1.0 */
const EXPRESSION_SPAN = 0.38

/** 从 blendshape 分数算嘴形与眉毛；全都没读到返回 null，调用方整帧跳过 */
export function faceExtrasFromScores(
  scores: Record<string, number | undefined>
): FaceExtras | null {
  const smile = pairMean(
    scores[FACE_BLEND_NAME.MOUTH_SMILE_LEFT],
    scores[FACE_BLEND_NAME.MOUTH_SMILE_RIGHT]
  )
  const frown = pairMean(
    scores[FACE_BLEND_NAME.MOUTH_FROWN_LEFT],
    scores[FACE_BLEND_NAME.MOUTH_FROWN_RIGHT]
  )
  const browUp = pairMean(
    scores[FACE_BLEND_NAME.BROW_OUTER_UP_LEFT],
    scores[FACE_BLEND_NAME.BROW_OUTER_UP_RIGHT],
    scores[FACE_BLEND_NAME.BROW_INNER_UP]
  )
  const browDown = pairMean(
    scores[FACE_BLEND_NAME.BROW_DOWN_LEFT],
    scores[FACE_BLEND_NAME.BROW_DOWN_RIGHT]
  )
  if (
    smile === undefined &&
    frown === undefined &&
    browUp === undefined &&
    browDown === undefined
  ) {
    return null
  }
  return {
    form: signedExpression((smile ?? 0) - (frown ?? 0)),
    brow: signedExpression((browUp ?? 0) - (browDown ?? 0)),
  }
}

/** 已定义分数的平均；一个都没有就是 undefined（不是 0）。 */
function pairMean(...values: Array<number | undefined>): number | undefined {
  let sum = 0
  let count = 0
  for (const raw of values) {
    const v = clampScore(raw)
    if (v === undefined) continue
    sum += v
    count += 1
  }
  if (count === 0) return undefined
  return sum / count
}

/** 分数差 → -1~1：先减底噪再拉伸，最后钳住。 */
function signedExpression(diff: number): number {
  const magnitude = Math.abs(diff)
  if (magnitude <= EXPRESSION_DEADZONE) return 0
  const scaled = (magnitude - EXPRESSION_DEADZONE) / EXPRESSION_SPAN
  return clampSigned(diff < 0 ? -scaled : scaled)
}

function clampSigned(v: number): number {
  if (!Number.isFinite(v)) return 0
  if (v < -1) return -1
  if (v > 1) return 1
  return v
}

/** 一只眼睛的方向，-1（图像左/下）~ 1（图像右/上）。 */
export interface EyeDirection {
  x: number
  y: number
}

/** 虹膜自然活动范围只占眼窝中间约 40%，放大 2.2 倍铺满 Cubism 的 ±1 */
const EYE_GAZE_GAIN = 2.2

/**
 * 从虹膜关键点算双眼指向（图像坐标系，x 右为正、y 下为正）。
 * 关键点不足 478 个、眼宽不足或数值非有限时返回 null；两眼各自算完再平均，
 * 单眼被遮挡时另一只眼仍能撑住
 */
export function eyeGazeFromLandmarks(
  landmarks: readonly FaceLandmark[]
): { left: EyeDirection; right: EyeDirection; x: number; y: number } | null {
  const left = eyeRatio(
    landmarks,
    FACE_LANDMARK.IRIS_LEFT,
    FACE_LANDMARK.EYE_LEFT_IN_IMAGE,
    FACE_LANDMARK.EYE_LEFT_INNER,
    FACE_LANDMARK.EYE_LEFT_UPPER,
    FACE_LANDMARK.EYE_LEFT_LOWER
  )
  const right = eyeRatio(
    landmarks,
    FACE_LANDMARK.IRIS_RIGHT,
    FACE_LANDMARK.EYE_RIGHT_IN_IMAGE,
    FACE_LANDMARK.EYE_RIGHT_INNER,
    FACE_LANDMARK.EYE_RIGHT_UPPER,
    FACE_LANDMARK.EYE_RIGHT_LOWER
  )
  if (!left && !right) return null
  const xs = [left?.x, right?.x].filter((v): v is number => v !== undefined)
  const ys = [left?.y, right?.y].filter((v): v is number => v !== undefined)
  return {
    left: left ?? { x: 0, y: 0 },
    right: right ?? { x: 0, y: 0 },
    x: xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length),
    y: ys.reduce((a, b) => a + b, 0) / Math.max(1, ys.length),
  }
}

/** 单眼：虹膜中心在内外眼角、上下眼睑之间的比例；用 min/max 规避左右眼索引方向相反 */
function eyeRatio(
  landmarks: readonly FaceLandmark[],
  irisIdx: number,
  cornerA: number,
  cornerB: number,
  lidA: number,
  lidB: number
): EyeDirection | null {
  const iris = landmarks[irisIdx]
  const a = landmarks[cornerA]
  const b = landmarks[cornerB]
  const up = landmarks[lidA]
  const down = landmarks[lidB]
  if (!iris || !a || !b || !up || !down) return null
  const values = [iris.x, iris.y, a.x, b.x, up.y, down.y]
  if (!values.every(Number.isFinite)) return null

  const xMin = Math.min(a.x, b.x)
  const xMax = Math.max(a.x, b.x)
  const yMin = Math.min(up.y, down.y)
  const yMax = Math.max(up.y, down.y)
  const eyeW = xMax - xMin
  const eyeH = yMax - yMin
  // 眼宽不足 0.4% 屏宽说明人离得太远；高度太小说明闭着眼
  if (eyeW < 0.004 || eyeH < 0.002) return null

  const tx = (iris.x - xMin) / eyeW
  const ty = (iris.y - yMin) / eyeH
  return {
    x: clampSigned((tx - 0.5) * 2 * EYE_GAZE_GAIN),
    // 图像 y 向下，虹膜偏下即往下看；渲染时再翻符号
    y: clampSigned((ty - 0.5) * 2 * EYE_GAZE_GAIN),
  }
}

/** 位姿矩阵解出的原始量（未减基线、未归一化） */
export interface RawHeadPose {
  /** 偏航（绕 Y 轴），弧度，符号由运行时的坐标系决定 */
  yaw: number
  /** 俯仰（绕 X 轴），弧度 */
  pitch: number
  /** 滚转（绕 Z 轴），弧度 */
  roll: number
  /** 平移，量级约等于离镜头多少厘米 */
  tx: number
  ty: number
  tz: number
}

/**
 * 从 MediaPipe 的 `facialTransformationMatrixes[0].data` 解出 6DOF 姿态。
 * 运行时可能按行或按列存矩阵，旋转部分无法区分；取平移模长更大的那种解释
 */
export function headPoseFromMatrix(
  data: readonly number[] | null | undefined
): RawHeadPose | null {
  if (!data || data.length < 16) return null
  if (!Array.from(data).every(Number.isFinite)) return null

  const col = readMatrix(data, true)
  const row = readMatrix(data, false)
  const m = magnitude(row) > magnitude(col) ? row : col

  // tz 是脸到相机的距离，为 0 时后续比例无意义
  if (!(Math.abs(m.tz) > 1e-6)) return null

  const pitch = Math.asin(clampNum(-m.r12, -1, 1))
  const yaw = Math.atan2(m.r02, m.r22)
  const roll = Math.atan2(m.r10, m.r11)
  return { yaw, pitch, roll, tx: m.tx, ty: m.ty, tz: m.tz }
}

interface MatrixPart {
  r02: number
  r10: number
  r11: number
  r12: number
  r22: number
  tx: number
  ty: number
  tz: number
}

/** 按指定布局读出计算所需的旋转项与平移，跳过透视行 */
function readMatrix(data: readonly number[], columnMajor: boolean): MatrixPart {
  const at = (r: number, c: number) =>
    columnMajor ? data[c * 4 + r] : data[r * 4 + c]
  return {
    r02: at(0, 2),
    r10: at(1, 0),
    r11: at(1, 1),
    r12: at(1, 2),
    r22: at(2, 2),
    tx: at(0, 3),
    ty: at(1, 3),
    tz: at(2, 3),
  }
}

function magnitude(m: MatrixPart): number {
  return Math.hypot(m.tx, m.ty, m.tz)
}

/** 归一化后的头部姿态，全部 -1~1，0 为正对镜头 */
export interface HeadPoseSample {
  yaw: number
  pitch: number
  roll: number
  /** 头部左右平移造成的视差（正 = 向右） */
  offX: number
  /** 上下平移造成的视差（正 = 向下） */
  offY: number
  /** 前后移动（正 = 靠近镜头） */
  depth: number
}

/** 偏航 ±40°、俯仰 ±30° 为转到头；滚转复用 MAX_ROLL_RAD */
const MAX_YAW_RAD = 0.698
const MAX_PITCH_RAD = 0.524
/** 平移按位移 / 距离归一化，与坐姿远近无关 */
const OFFSET_SPAN = 0.3
/** 深度按相对变化量归一化，前后挪 30% 距离算到头 */
const DEPTH_SPAN = 0.3

/** 标定基线：正对镜头时各项的原始值。 */
export interface HeadPoseNeutral {
  yaw: number
  pitch: number
  roll: number
  /** tx/tz：与距离无关的水平偏移比例 */
  txRatio: number
  tyRatio: number
  tz: number
}

/**
 * 原始姿态 → -1~1。
 * `signs` 是标定期对齐出的三个 ±1（见 face-tracker 的 alignSigns），这里只负责乘上去
 */
export function headPoseFromRaw(
  raw: RawHeadPose,
  neutral: HeadPoseNeutral,
  signs: { yaw: number; pitch: number; roll: number }
): HeadPoseSample | null {
  if (!(Math.abs(raw.tz) > 1e-6)) return null
  const txRatio = raw.tx / raw.tz
  const tyRatio = raw.ty / raw.tz
  return {
    yaw: clampSigned(
      (signs.yaw * wrapAngle(raw.yaw - neutral.yaw)) / MAX_YAW_RAD
    ),
    pitch: clampSigned(
      (signs.pitch * wrapAngle(raw.pitch - neutral.pitch)) / MAX_PITCH_RAD
    ),
    roll: clampSigned(
      (signs.roll * wrapAngle(raw.roll - neutral.roll)) / MAX_ROLL_RAD
    ),
    offX: clampSigned((txRatio - neutral.txRatio) / OFFSET_SPAN),
    offY: clampSigned((tyRatio - neutral.tyRatio) / OFFSET_SPAN),
    depth: clampSigned((neutral.tz / raw.tz - 1) / DEPTH_SPAN),
  }
}

/**
 * 由标定样本与几何量的乘积和判断符号：同向为正，反向为负。
 * 和为 0（几乎没动）时按 +1
 */
export function alignSign(samples: ReadonlyArray<[number, number]>): number {
  let sum = 0
  for (const [a, b] of samples) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue
    sum += a * b
  }
  return sum < 0 ? -1 : 1
}

/** 角度差折到 -π~π：跨过 ±180° 时不能让差值突然变成 300°。 */
function wrapAngle(rad: number): number {
  if (!Number.isFinite(rad)) return 0
  let v = rad
  while (v > Math.PI) v -= Math.PI * 2
  while (v < -Math.PI) v += Math.PI * 2
  return v
}

function clampNum(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return 0
  if (v < min) return min
  if (v > max) return max
  return v
}
