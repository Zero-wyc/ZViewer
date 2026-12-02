import type { Live2DModelKind } from '../types.ts'
import { clampDragOffset, type DragOffset } from './drag.ts'

// 拖拽位置是本机偏好，不同步也不读名册；按人记账（显示名优先，无名字退回 sid），
// 同名共用一份。读取只夹取上限，不修正可见性

const STORAGE_KEY = 'zviewer.live2d.drag-prefs'

/** localStorage 最多保留 64 人 */
const MAX_ENTRIES = 64

/** 新键前缀，与旧 kind:modelId 键区分 */
const PERSON_PREFIX = 'p:'

/**
 * 每个人的一条记录：横向/纵向偏移。
 * 老记录里的 top/bottom 字段读取时忽略
 */
type PrefEntry = DragOffset

type PrefMap = Record<string, PrefEntry>

/** 存储接口，便于在 node 单测中注入替代实现 */
export interface DragPrefStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): DragPrefStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}

/**
 * 记账键：显示名优先，无名字退回 sid。
 * sid 只在当前连接有效，不适合跨会话记忆
 */
export function dragPrefKey(name: string, sid: string): string {
  const trimmed = name.trim()
  return trimmed ? `${PERSON_PREFIX}${trimmed}` : `${PERSON_PREFIX}sid:${sid}`
}

/** 旧 kind:modelId 键，仅本人记录需要迁移 */
export function legacyDragKey(kind: Live2DModelKind, modelId: string): string {
  return modelId ? `${kind}:${modelId}` : ''
}

function readAll(storage: DragPrefStorage): PrefMap {
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: PrefMap = {}
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>
    )) {
      if (!value || typeof value !== 'object') continue
      const { x, y } = value as { x?: unknown; y?: unknown }
      if (typeof x !== 'number' || typeof y !== 'number') continue
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      // 老数据可能越界，读取时再夹取
      out[key] = clampDragOffset(x, y)
    }
    return out
  } catch {
    return {}
  }
}

function writeAll(storage: DragPrefStorage, map: PrefMap): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 配额满或隐私模式下忽略写入失败
  }
}

/**
 * 读取某人的偏移，未记录或记在原点时返回 null。
 * legacyKey 命中后迁移到新键并删掉老键，避免重置后被老键复活
 */
export function loadDragPref(
  name: string,
  sid: string,
  legacyKey = '',
  storage: DragPrefStorage | null = defaultStorage()
): DragOffset | null {
  if (!storage || (!sid && !name.trim())) return null
  const map = readAll(storage)
  const key = dragPrefKey(name, sid)
  let value = map[key]
  if (!value && legacyKey && map[legacyKey]) {
    value = map[legacyKey]
    delete map[legacyKey]
    map[key] = value
    writeAll(storage, map)
  }
  if (!value) return null
  if (Math.abs(value.x) < 1e-4 && Math.abs(value.y) < 1e-4) return null
  return { x: value.x, y: value.y }
}

/** 记下某人的偏移，`legacyKey` 有值时一并清掉老记录 */
export function saveDragPref(
  name: string,
  sid: string,
  x: number,
  y: number,
  legacyKey = '',
  storage: DragPrefStorage | null = defaultStorage()
): void {
  if (!storage || (!sid && !name.trim())) return
  const key = dragPrefKey(name, sid)
  const map = readAll(storage)
  // 先删再写：按插入顺序淘汰最久未用的记录
  delete map[key]
  if (legacyKey) delete map[legacyKey]
  map[key] = clampDragOffset(x, y)
  const keys = Object.keys(map)
  if (keys.length > MAX_ENTRIES) {
    for (const stale of keys.slice(0, keys.length - MAX_ENTRIES)) {
      delete map[stale]
    }
  }
  writeAll(storage, map)
}

/** 忘掉某人的偏移，用于「回到原位」 */
export function clearDragPref(
  name: string,
  sid: string,
  legacyKey = '',
  storage: DragPrefStorage | null = defaultStorage()
): void {
  if (!storage || (!sid && !name.trim())) return
  const map = readAll(storage)
  const key = dragPrefKey(name, sid)
  let changed = false
  if (key in map) {
    delete map[key]
    changed = true
  }
  if (legacyKey && legacyKey in map) {
    delete map[legacyKey]
    changed = true
  }
  if (changed) writeAll(storage, map)
}

/** 清空所有人的偏移，用于拖拽模式的「回到默认」 */
export function clearAllDragPrefs(
  storage: DragPrefStorage | null = defaultStorage()
): void {
  if (!storage) return
  writeAll(storage, {})
}
