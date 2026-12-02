import type { Live2DPeer } from '../types'
import { clampDragOffset } from './drag.ts'
import { mapPointerToAspect } from './pointer-map.ts'

// 场景状态：高频数据的唯一存放处
//
// 指针 15Hz 上报、60fps 平滑，放进 zustand 会让整个房间页重渲染；这里用模块级 Map，渲染器每帧直接读
// React 只订阅成员名册这类低频变化

export interface SceneEntry {
  peer: Live2DPeer
  /** 平滑后的当前注视目标（归一化，本端视口） */
  currentX: number
  currentY: number
  /** 目标值（远端最新上报或本机指针） */
  targetX: number
  targetY: number
  /** 最近一次指针变化的时间戳，判定活跃与降级用 */
  lastActiveAt: number

  // 面部动捕与视线一样分目标与当前：网络上是 15Hz 台阶，渲染要 60fps 连续量
  currentMouth: number
  currentEyes: number
  targetMouth: number
  targetEyes: number
  /**
   * 表情细节与歪头：0~1 编码，0.5 为中性
   *
   * 与嘴、眼分开传：那两项中位是 0 和 1，这三项中位是 0.5，混在一个通道里渲染端要按位置猜语义
   */
  currentForm: number
  currentBrow: number
  currentRoll: number
  targetForm: number
  targetBrow: number
  targetRoll: number
  /**
   * 3D 头部与眼球：0~1 编码，0.5 居中，eyeLeft/eyeRight 中性为 1
   *
   * headX/headY 为偏航俯仰，offX/offY 为 6DOF 平移视差，depth 为前后位移，gazeX/gazeY 为眼球指向
   * 老服务端不发这几项时保持中值，画面与改造前一致
   */
  currentHeadX: number
  currentHeadY: number
  currentOffX: number
  currentOffY: number
  currentDepth: number
  currentGazeX: number
  currentGazeY: number
  currentEyeLeft: number
  currentEyeRight: number
  targetHeadX: number
  targetHeadY: number
  targetOffX: number
  targetOffY: number
  targetDepth: number
  targetGazeX: number
  targetGazeY: number
  targetEyeLeft: number
  targetEyeRight: number
  /**
   * 最近一次收到面部数据的时刻，0 表示这个成员没在动捕
   *
   * 渲染器只在 FACE_TTL 内接管嘴、眼、表情参数，超时还给引擎自己眨
   */
  faceAt: number
  /**
   * 最近一次收到 3D 头部数据的时刻，0 表示没有 3D 头部
   *
   * 协议里 3D 是可选追加项，渲染器据此决定是否接管偏航俯仰，无条件接管会把头钉死在正前方
   */
  headAt: number
  /** 最近一次收到眼球数据的时刻，只对支持的客户端有意义 */
  eyeAt: number

  // 语音口型：只驱动嘴
  // 动捕数据新鲜时这两项完全不参与渲染，摄像头测的嘴比麦克风响度准
  // 不能写进 currentMouth/targetMouth：那一族带 faceAt，写进去等于声明他的眼和表情也归动捕管
  // 后果是整段说话期间都不眨眼
  currentVoiceMouth: number
  targetVoiceMouth: number
  /** 最近一次收到语音嘴型的时刻，0 表示这个人没开语音口型 */
  voiceAt: number

  // 拖拽偏移：纯本机位置，不同步给别人
  // 分目标与当前以保留回位、换窗口时的平滑，本人拖拽时两者一起写，跟手
  targetDragX: number
  targetDragY: number
  currentDragX: number
  currentDragY: number
}

const entries = new Map<string, SceneEntry>()

export function getEntry(sid: string): SceneEntry | undefined {
  return entries.get(sid)
}

export function listEntries(): SceneEntry[] {
  return [...entries.values()].sort((a, b) => a.peer.ord - b.peer.ord)
}

export function size(): number {
  return entries.size
}

/** 新增或更新成员的模型声明，保留已有的平滑状态，避免换模型时视线跳一下 */
export function upsertPeer(peer: Live2DPeer, now = Date.now()): SceneEntry {
  const existing = entries.get(peer.sid)
  if (existing) {
    existing.peer = peer
    existing.lastActiveAt = now
    // 位置不动：拖拽是本机偏好，名册里那一份与这台设备的摆法无关
    // 跟着整行走的话，任何一次 upsert（换模型、重连补快照）都会把拖好的位置打回服务端的值
    return existing
  }
  const entry: SceneEntry = {
    peer,
    currentX: peer.x,
    currentY: peer.y,
    targetX: peer.x,
    targetY: peer.y,
    lastActiveAt: now,
    currentMouth: 0,
    currentEyes: 1,
    targetMouth: 0,
    targetEyes: 1,
    // 中性：不笑不撇嘴、眉毛平、头端正、眼球居中、眼全睁
    currentForm: 0.5,
    currentBrow: 0.5,
    currentRoll: 0.5,
    targetForm: 0.5,
    targetBrow: 0.5,
    targetRoll: 0.5,
    currentHeadX: 0.5,
    currentHeadY: 0.5,
    currentOffX: 0.5,
    currentOffY: 0.5,
    currentDepth: 0.5,
    currentGazeX: 0.5,
    currentGazeY: 0.5,
    currentEyeLeft: 1,
    currentEyeRight: 1,
    targetHeadX: 0.5,
    targetHeadY: 0.5,
    targetOffX: 0.5,
    targetOffY: 0.5,
    targetDepth: 0.5,
    targetGazeX: 0.5,
    targetGazeY: 0.5,
    targetEyeLeft: 1,
    targetEyeRight: 1,
    // 新条目先不接管面部参数，等这一路真的来了一帧动捕数据
    // 3D 与眼球例外：快照里带了掩码说明他确实在动捕且开着 3D，按新鲜处理
    // 否则刚进房的人要等最多 100ms 才看到别人转头、斜眼
    faceAt: 0,
    headAt: peer.headActive ? now : 0,
    eyeAt: peer.eyeActive ? now : 0,
    currentVoiceMouth: 0,
    targetVoiceMouth: 0,
    voiceAt: 0,
    // 新条目先站在默认槽位，记忆位置由 hooks/useDragPrefs 在这个人出现在名册时套上
    targetDragX: 0,
    targetDragY: 0,
    currentDragX: 0,
    currentDragY: 0,
  }
  entries.set(peer.sid, entry)
  return entry
}

export function removePeer(sid: string): void {
  entries.delete(sid)
}

export function clearScene(): void {
  entries.clear()
}

/**
 * 取一份场景快照（浅拷贝），用于全量重拉时保住连续量
 *
 * 服务端快照先 clearScene() 再逐行 upsert，新条目的平滑状态全是初值
 * 重连、live2d-request 补拉与任何快照重放，若不恢复就会让所有人的模型瞬移回默认槽位和中性表情
 */
export function captureSmooth(): Map<string, SceneEntry> {
  const out = new Map<string, SceneEntry>()
  for (const [sid, entry] of entries) out.set(sid, { ...entry })
  return out
}

/**
 * 把上一份快照里的连续量套回同名条目
 *
 * 只恢复当前值、目标值与时间戳，名册部分（模型、排序）必须用服务端刚发来的那一份
 * 拖拽全是本机状态，目标值也要恢复，只恢复 current 会让角色下一帧滑回槽位
 */
export function restoreSmooth(prev: Map<string, SceneEntry>): void {
  for (const [sid, entry] of entries) {
    const old = prev.get(sid)
    if (!old) continue
    entry.currentX = old.currentX
    entry.currentY = old.currentY
    entry.targetX = old.targetX
    entry.targetY = old.targetY
    entry.lastActiveAt = old.lastActiveAt
    entry.currentMouth = old.currentMouth
    entry.currentEyes = old.currentEyes
    entry.targetMouth = old.targetMouth
    entry.targetEyes = old.targetEyes
    entry.currentForm = old.currentForm
    entry.currentBrow = old.currentBrow
    entry.currentRoll = old.currentRoll
    entry.targetForm = old.targetForm
    entry.targetBrow = old.targetBrow
    entry.targetRoll = old.targetRoll
    entry.currentHeadX = old.currentHeadX
    entry.currentHeadY = old.currentHeadY
    entry.currentOffX = old.currentOffX
    entry.currentOffY = old.currentOffY
    entry.currentDepth = old.currentDepth
    entry.currentGazeX = old.currentGazeX
    entry.currentGazeY = old.currentGazeY
    entry.currentEyeLeft = old.currentEyeLeft
    entry.currentEyeRight = old.currentEyeRight
    entry.targetHeadX = old.targetHeadX
    entry.targetHeadY = old.targetHeadY
    entry.targetOffX = old.targetOffX
    entry.targetOffY = old.targetOffY
    entry.targetDepth = old.targetDepth
    entry.targetGazeX = old.targetGazeX
    entry.targetGazeY = old.targetGazeY
    entry.targetEyeLeft = old.targetEyeLeft
    entry.targetEyeRight = old.targetEyeRight
    entry.faceAt = old.faceAt
    entry.headAt = old.headAt
    entry.eyeAt = old.eyeAt
    entry.currentVoiceMouth = old.currentVoiceMouth
    entry.targetVoiceMouth = old.targetVoiceMouth
    entry.voiceAt = old.voiceAt
    entry.currentDragX = old.currentDragX
    entry.currentDragY = old.currentDragY
    entry.targetDragX = old.targetDragX
    entry.targetDragY = old.targetDragY
  }
}

/**
 * 写入远端指针
 *
 * ar 是发送端的宽高比，这里立即换算成本端坐标，渲染只认归一化值
 */
export function setRemotePointer(
  sid: string,
  x: number,
  y: number,
  ar: number,
  targetAr: number
): void {
  const entry = entries.get(sid)
  if (!entry) return
  const mapped = mapPointerToAspect({ x, y, ar }, targetAr)
  entry.targetX = mapped.x
  entry.targetY = mapped.y
  entry.lastActiveAt = Date.now()
}

/** 本机指针：直接是本端坐标，不做比例换算 */
export function setLocalPointer(sid: string, x: number, y: number): void {
  const entry = entries.get(sid)
  if (!entry) return
  entry.targetX = x
  entry.targetY = y
  entry.lastActiveAt = Date.now()
}

/**
 * 一帧面部姿态的可选部分，与嘴、眼分开传
 *
 * 全部 0~1；老服务端与老客户端只给前三项，其余缺省表示这一帧没带，此时保持上一帧，不能按中性覆盖
 */
export interface FaceStateInput {
  form: number
  brow: number
  roll: number
  headX?: number
  headY?: number
  offX?: number
  offY?: number
  depth?: number
  gazeX?: number
  gazeY?: number
  eyeLeft?: number
  eyeRight?: number
  /** 这一帧的 3D 头部与眼球是否有效，缺省时带了值即算 */
  headActive?: boolean
  eyeActive?: boolean
}

/**
 * 写入面部姿态，本机与远端共用；值已是 0~1 绝对值，不做宽高比换算
 *
 * extras 缺省时保持原值：鼠标上报（没有面部数据）走这条路径，不能因一次指针移动把别人的笑脸抹平成中性
 */
export function setFace(
  sid: string,
  mouth: number,
  eyes: number,
  extras?: FaceStateInput
): void {
  const entry = entries.get(sid)
  if (!entry) return
  if (Number.isFinite(mouth)) entry.targetMouth = clamp01(mouth)
  if (Number.isFinite(eyes)) entry.targetEyes = clamp01(eyes)
  if (extras) {
    assign(extras.form, (v) => (entry.targetForm = v))
    assign(extras.brow, (v) => (entry.targetBrow = v))
    assign(extras.roll, (v) => (entry.targetRoll = v))
    assign(extras.headX, (v) => (entry.targetHeadX = v))
    assign(extras.headY, (v) => (entry.targetHeadY = v))
    assign(extras.offX, (v) => (entry.targetOffX = v))
    assign(extras.offY, (v) => (entry.targetOffY = v))
    assign(extras.depth, (v) => (entry.targetDepth = v))
    assign(extras.gazeX, (v) => (entry.targetGazeX = v))
    assign(extras.gazeY, (v) => (entry.targetGazeY = v))
    assign(extras.eyeLeft, (v) => (entry.targetEyeLeft = v))
    assign(extras.eyeRight, (v) => (entry.targetEyeRight = v))
    // 3D 与眼球是可选通道，老客户端永远不带，渲染器靠时间戳决定是否接管参数
    // 可用性优先看显式标记：关掉 3D 的发送端会带中值，不能当成他在正对镜头
    const headOk =
      extras.headActive ?? (finite(extras.headX) || finite(extras.headY))
    const eyeOk =
      extras.eyeActive ?? (finite(extras.gazeX) || finite(extras.gazeY))
    if (headOk) entry.headAt = Date.now()
    if (eyeOk) entry.eyeAt = Date.now()
  }
  entry.faceAt = Date.now()
}

/** 字段带有限数值才算有值 */
function finite(value: number | undefined): boolean {
  return value !== undefined && Number.isFinite(value)
}

/** 有限数才写目标；12 个字段走同一套判断，漏一个的表现是某个通道永远停在中性 */
function assign(value: number | undefined, set: (v: number) => void): void {
  if (value === undefined || !Number.isFinite(value)) return
  set(clamp01(value))
}

/** 面部姿态是否由动捕接管（数据新鲜），渲染器与平滑判据共用 */
export function isFaceActive(entry: SceneEntry, ttlMs: number): boolean {
  return entry.faceAt > 0 && Date.now() - entry.faceAt < ttlMs
}

/**
 * 写入语音口型（只有嘴），本机与远端共用
 *
 * 不走 setFace：那条路会给 faceAt 打时间戳，等于把眼、表情、歪头也交给上报方接管
 */
export function setVoiceMouth(sid: string, mouth: number): void {
  const entry = entries.get(sid)
  if (!entry) return
  if (Number.isFinite(mouth)) entry.targetVoiceMouth = clamp01(mouth)
  entry.voiceAt = Date.now()
}

/** 语音嘴型是否仍然新鲜，超时就把嘴还给引擎，否则静音后嘴会一直张着 */
export function isVoiceActive(entry: SceneEntry, ttlMs: number): boolean {
  return entry.voiceAt > 0 && Date.now() - entry.voiceAt < ttlMs
}

/**
 * 这个人现在是否真的在出声，名字标签据此高亮
 *
 * 开着麦不说话时对方仍会推一帧嘴型 0 收尾，只看数据新鲜会把所有开麦的人算成在说话
 * 嘴型非 0 才说明越过了噪声门（见 micLevelToMouth）
 */
export function isVoiceSpeaking(entry: SceneEntry, ttlMs: number): boolean {
  return isVoiceActive(entry, ttlMs) && entry.targetVoiceMouth > 0
}

function clamp01(v: number): number {
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}

/**
 * 本机拖拽偏移，目标与当前一起写
 *
 * 拖动必须跟手，走平滑会像被橡皮筋拽着
 * 任何角色都能拖，槽位只是基准；位置不同步给任何人，挪开别人的角色不影响他自己的画面
 */
export function setLocalDrag(sid: string, x: number, y: number): void {
  const entry = entries.get(sid)
  if (!entry) return
  const next = clampDragOffset(x, y)
  entry.targetDragX = next.x
  entry.targetDragY = next.y
  entry.currentDragX = next.x
  entry.currentDragY = next.y
}

/**
 * 平滑地把偏移送回某个位置，回位用
 *
 * 只写目标值，渲染器按帧插值过去，而不是瞬移
 */
export function moveDragTo(sid: string, x: number, y: number): void {
  const entry = entries.get(sid)
  if (!entry) return
  const next = clampDragOffset(x, y)
  entry.targetDragX = next.x
  entry.targetDragY = next.y
}

/**
 * 槽位排布：n 个模型在底部等距站开
 *
 * 只看服务端下发的 ord 顺序，不看数组下标，人数变化时各端必须算出同一个位置
 */
export function slotX(index: number, total: number): number {
  const n = Math.max(1, total)
  const i = Math.max(0, Math.min(n - 1, index))
  return (i + 1) / (n + 1)
}
