// 别人角色的缩放是本机偏好，不进房间状态
//
// 每人窗口尺寸与观看距离不同；跟名册同步时一次拖拽会改掉所有人看到的大小，且每个中间值都要广播一整行
// 按显示名记账：sid 是连接级的，重连就换；没有名字时退回 sid，只在本连接内有效，同名共用一份

/**
 * 缩放范围，与滑杆一致
 *
 * 上限 3：2 倍时模型高 84% 视口，全身模型仍显小，要放到下半身被裁掉需要余量
 * 下限 0.5：一排站六个人时还得能缩
 */
export const PEER_SCALE_MIN = 0.5
export const PEER_SCALE_MAX = 3

const STORAGE_KEY = 'zviewer.live2d.peer-scales'

/** 最多记 64 人，够一屋子，也不让 localStorage 无限增长 */
const MAX_ENTRIES = 64

/**
 * 存储的最小接口
 *
 * 单测跑在 node 里没有 localStorage，隐私模式下访问它会抛异常
 */
export interface PeerScaleStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

type ScaleMap = Record<string, number>

function defaultStorage(): PeerScaleStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}

/**
 * 解析结果缓存，按存储对象身份区分
 *
 * 渲染器每帧、每个成员都要问一次大小，不能每次 JSON.parse（6 个模型 × 60fps）
 */
let memo: { storage: PeerScaleStorage; map: ScaleMap } | null = null

function readMap(storage: PeerScaleStorage | null): ScaleMap {
  if (!storage) return {}
  if (memo && memo.storage === storage) return memo.map
  let map: ScaleMap = {}
  try {
    const raw = storage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object') {
      for (const [key, value] of Object.entries(
        parsed as Record<string, unknown>
      )) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        map[key] = clampScale(value)
      }
    }
  } catch {
    map = {}
  }
  memo = { storage, map }
  return map
}

function writeMap(storage: PeerScaleStorage, map: ScaleMap): void {
  // 先写缓存，写盘失败（配额满 / 隐私模式）时本次会话的观感仍生效
  memo = { storage, map }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 存不下就作罢
  }
}

function clampScale(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1
  return Math.min(PEER_SCALE_MAX, Math.max(PEER_SCALE_MIN, value))
}

/** 记账键：显示名优先，没有名字退回 sid */
export function peerScaleKey(name: string, sid: string): string {
  const trimmed = name.trim()
  return trimmed || `sid:${sid}`
}

/** 读取某人的缩放，没调过返回 null（调用方按 1 处理） */
export function peerScaleOf(
  name: string,
  sid: string,
  storage: PeerScaleStorage | null = defaultStorage()
): number | null {
  if (!sid && !name) return null
  const found = readMap(storage)[peerScaleKey(name, sid)]
  return found === undefined ? null : found
}

/** 记下某人的缩放，滑杆每动一档都会调 */
export function setPeerScale(
  name: string,
  sid: string,
  scale: number,
  storage: PeerScaleStorage | null = defaultStorage()
): void {
  if (!storage || (!sid && !name)) return
  const key = peerScaleKey(name, sid)
  const map = { ...readMap(storage) }
  // 先删再写，对象保持插入顺序，靠顺序做淘汰
  delete map[key]
  map[key] = clampScale(scale)
  const keys = Object.keys(map)
  if (keys.length > MAX_ENTRIES) {
    for (const stale of keys.slice(0, keys.length - MAX_ENTRIES)) {
      delete map[stale]
    }
  }
  writeMap(storage, map)
}

/** 忘掉所有人的缩放，重置用 */
export function clearPeerScales(
  storage: PeerScaleStorage | null = defaultStorage()
): void {
  if (!storage) return
  // 先走一次 readMap，否则未读过时 memo 为空，盘上的数据会留下
  if (Object.keys(readMap(storage)).length === 0) return
  writeMap(storage, {})
}
