import { useSyncExternalStore, useMemo } from 'react'
import type { BilibiliParseOptions } from './types'

/** localStorage 持久化 key */
const STORAGE_KEY = 'zcontrol:bilibili-parse-options'
/** 跨组件同步用的自定义事件名 */
const OPTIONS_CHANGE_EVENT = 'zcontrol:bilibili-parse-options-change'

/** 默认解析偏好（新影片在未配置前使用此默认值） */
export const DEFAULT_PARSE_OPTIONS = {
  preferMp4: true,
  bufferMode: false,
  cliEnabled: false,
}

/** 归一化后的解析偏好（所有字段都有确定值） */
export type NormalizedParseOptions = {
  preferMp4: boolean
  bufferMode: boolean
  cliEnabled: boolean
  /** 启用 CLI 之前保存的播放模式 */
  cliPrevPreferMp4?: boolean
  /** 是否有显式配置；false 时回退管理员基础设置 */
  configured: boolean
}

/** 存储格式：以 movieId 字符串为 key 的配置映射 */
type ParseOptionsMap = Record<string, BilibiliParseOptions>

/** 读全部配置；检测到旧版单对象格式视为迁移数据，返回空映射 */
function readAllOptions(): ParseOptionsMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        // 旧格式：顶层直接含 preferMp4/bufferMode 字段
        if (
          'preferMp4' in parsed ||
          'bufferMode' in parsed ||
          'p2pEnabled' in parsed
        ) {
          return {}
        }
        return parsed as ParseOptionsMap
      }
    }
  } catch {
    // 忽略 localStorage 读取异常
  }
  return {}
}

function writeAllOptions(map: ParseOptionsMap): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 忽略写入异常（例如隐私模式）
  }
}

/** 归一化单个影片的配置（填充默认值） */
function normalizeOptions(
  opts: BilibiliParseOptions | undefined
): NormalizedParseOptions {
  // 缺省字段用 ?? 填充：用 === true 会把 undefined 当 false，与默认 MP4 不一致
  return {
    preferMp4: opts?.preferMp4 ?? DEFAULT_PARSE_OPTIONS.preferMp4,
    bufferMode: opts?.bufferMode ?? DEFAULT_PARSE_OPTIONS.bufferMode,
    cliEnabled: opts?.cliEnabled ?? DEFAULT_PARSE_OPTIONS.cliEnabled,
    cliPrevPreferMp4: opts?.cliPrevPreferMp4,
    configured: opts !== undefined,
  }
}

/** 读指定影片的解析偏好；未配置返回默认值 */
export function getBilibiliParseOptions(
  movieId: number
): NormalizedParseOptions {
  const map = readAllOptions()
  return normalizeOptions(map[String(movieId)])
}

/** 写入并派发变更事件，通知所有 useSyncExternalStore 订阅者 */
export function setBilibiliParseOptions(
  movieId: number,
  options: Partial<BilibiliParseOptions>
): void {
  const map = readAllOptions()
  const key = String(movieId)
  const current = map[key] || {}
  map[key] = { ...current, ...options }
  writeAllOptions(map)
  cachedSnapshot = getFullSnapshot()
  window.dispatchEvent(new Event(OPTIONS_CHANGE_EVENT))
}

// 跨组件同步：useSyncExternalStore 订阅全部影片的配置快照

let cachedSnapshot: Record<string, NormalizedParseOptions> = {}

function getFullSnapshot(): Record<string, NormalizedParseOptions> {
  const map = readAllOptions()
  const result: Record<string, NormalizedParseOptions> = {}
  for (const key of Object.keys(map)) {
    result[key] = normalizeOptions(map[key])
  }
  return result
}

function subscribePreference(callback: () => void): () => void {
  window.addEventListener(OPTIONS_CHANGE_EVENT, callback)
  window.addEventListener('storage', callback)
  return () => {
    window.removeEventListener(OPTIONS_CHANGE_EVENT, callback)
    window.removeEventListener('storage', callback)
  }
}

function getPreferenceSnapshot() {
  return cachedSnapshot
}

cachedSnapshot = getFullSnapshot()

/** 读指定影片偏好（preferMp4 + bufferMode + cliEnabled），跨组件同步 */
export function useBilibiliParsePreferences(
  movieId: number
): NormalizedParseOptions {
  const all = useSyncExternalStore(
    subscribePreference,
    getPreferenceSnapshot,
    getPreferenceSnapshot
  )
  return useMemo(
    () =>
      all[String(movieId)] ?? { ...DEFAULT_PARSE_OPTIONS, configured: false },
    [all, movieId]
  )
}
