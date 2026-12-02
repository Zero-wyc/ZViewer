// 从 model3.json 读表情与动作清单
//
// 引擎要等 Cubism Core 加载完、模型实例建好才有 internalModel，而面板在加载期间就要显示按钮
// 表情按下标寻址：同一份 JSON 在各端解析顺序一致，而导出时表情名常是空串或重名
// 动作按组名加下标寻址，组名由 Cubism 引擎使用，必须原样传回

import { parseMotionGroups, type ModelMotionGroup } from './motion-pick.ts'

export type { ModelMotionGroup }

export interface ModelExpressionEntry {
  index: number
  /** 模型声明的名字，可能是空串（官方素材常见），显示文案由调用方补 */
  name: string
}

export interface ModelMeta {
  expressions: ModelExpressionEntry[]
  /** 可展示的动作组（已排除待机）；空数组是常态 */
  motions: ModelMotionGroup[]
}

const EMPTY: ModelMeta = { expressions: [], motions: [] }

const cache = new Map<string, ModelMeta>()
const pending = new Map<string, Promise<ModelMeta>>()

/**
 * 读一次模型清单，表情与动作共用同一次请求
 *
 * 读不到返回空清单，不抛：没有表情或动作的模型是常态，不该阻塞面板
 */
export function loadModelMeta(url: string): Promise<ModelMeta> {
  if (!url) return Promise.resolve(EMPTY)
  const cached = cache.get(url)
  if (cached) return Promise.resolve(cached)
  const inFlight = pending.get(url)
  if (inFlight) return inFlight

  const task = fetch(url)
    .then((res) => (res.ok ? res.json() : null))
    .then((json: unknown) => {
      const meta: ModelMeta = {
        expressions: parseExpressions(json),
        motions: parseMotionGroups(json),
      }
      cache.set(url, meta)
      return meta
    })
    .catch(() => {
      // 失败也缓存，地址坏掉时反复重试只会刷控制台
      cache.set(url, EMPTY)
      return EMPTY
    })
    .finally(() => {
      pending.delete(url)
    })
  pending.set(url, task)
  return task
}

/** 只取表情 */
export function loadModelExpressions(
  url: string
): Promise<ModelExpressionEntry[]> {
  return loadModelMeta(url).then((meta) => meta.expressions)
}

/**
 * 解析表情清单，导出供单测；纯函数，不碰网络与 i18n
 * 「表情 N」的兜底文案在渲染期生成（见 Live2DContextMenu）
 */
export function parseExpressions(json: unknown): ModelExpressionEntry[] {
  const refs = (json as { FileReferences?: { Expressions?: unknown } } | null)
    ?.FileReferences
  const list = refs?.Expressions
  if (!Array.isArray(list)) return []
  const out: ModelExpressionEntry[] = []
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i] as { Name?: unknown } | null
    const name = typeof raw?.Name === 'string' ? raw.Name.trim() : ''
    out.push({ index: i, name })
  }
  return out
}

/** 清掉缓存，供测试与热更新使用 */
export function resetModelExpressionsCache(): void {
  cache.clear()
  pending.clear()
}
