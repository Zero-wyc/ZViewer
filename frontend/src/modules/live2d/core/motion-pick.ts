// 「戳一下」播哪个动作组，按 tap → flick → 任意非待机组的顺序挑
// Idle 是呼吸循环，被戳时播待机等于什么都没发生

/**
 * 判定待机组，各家导出命名不统一（Idle / idle / Idle_01 / idle2），前缀匹配即可
 * 不能用词边界，Idle_01 里 e 和 _ 都算词字符
 */
function isIdleGroup(group: string): boolean {
  return /^idle/i.test(group)
}

function hasMotions(list: unknown): boolean {
  return Array.isArray(list) && list.length > 0
}

/**
 * 从引擎的 motionManager.definitions 挑一个用于戳的组
 *
 * 入参可为 undefined（模型未加载完或引擎未暴露 definitions），此时返回空串，调用方只做抖动
 */
export function pickPokeGroup(
  definitions: Record<string, unknown> | undefined
): string {
  if (!definitions) return ''
  const groups = Object.keys(definitions).filter(
    (group) => hasMotions(definitions[group]) && !isIdleGroup(group)
  )
  if (groups.length === 0) return ''
  const tap = groups.find((group) => /tap/i.test(group))
  if (tap) return tap
  const flick = groups.find((group) => /flick/i.test(group))
  if (flick) return flick
  return groups[0]
}

/** 用户可点播的动作组，组名原样显示 */
export interface ModelMotionGroup {
  group: string
  /** 组内动作条数，界面只播第 1 条，数量用于提示 */
  count: number
}

/** 从 model3.json 挑出值得做成按钮的组，只排除待机，不做语义猜测 */

export function parseMotionGroups(json: unknown): ModelMotionGroup[] {
  const refs = (json as { FileReferences?: { Motions?: unknown } } | null)
    ?.FileReferences
  const motions = refs?.Motions
  if (!motions || typeof motions !== 'object' || Array.isArray(motions)) {
    return []
  }
  const out: ModelMotionGroup[] = []
  for (const [group, value] of Object.entries(
    motions as Record<string, unknown>
  )) {
    if (!group || isIdleGroup(group)) continue
    if (!hasMotions(value)) continue
    out.push({ group, count: (value as unknown[]).length })
  }
  return out
}
